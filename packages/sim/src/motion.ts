// Rozpoznawanie motion inputów: 236, 214, 623, 41236, 63214, 236236, 214214
// oraz ładowania ([4]6, [2]8). GDD §3.
//
// Historia kierunku jest w buforze stanu (`P_DIR_HIST`, 16 klatek), więc
// rollback ją cofa razem z resztą. Gdyby siedziała w module, po resymulacji
// gracz dostałby special, którego nie wykonał — i to jest desync, którego objaw
// pojawia się kilkaset klatek później.
//
// Kierunki trzymamy w notacji NUMPAD WZGLĘDEM FACING (5 = neutral), a nie jako
// surowe bity: dzięki temu 236 wykonane po zmianie strony nadal jest 236, a nie
// nagle 214. Konwersję robi `toNumpad` z kontraktu.

import {
  DIR_HISTORY,
  P_DIR_HIST,
  P_CHARGE_B,
  P_CHARGE_D,
  P_FACING,
  MotionId,
  toNumpad,
  resolveSocd,
} from '@xeno/proto';

/** Ile klatek trzeba trzymać tył/dół, żeby naładować ruch charge. */
export const CHARGE_FRAMES = 40;

/** Górna granica licznika ładowania (żeby nie rosło w nieskończoność). */
export const CHARGE_CAP = 120;

/** Ubytek ładowania po puszczeniu kierunku — daje ~15 klatek na wypuszczenie. */
export const CHARGE_DECAY = 8;

/**
 * Ile ostatnich klatek liczy się jako „przed chwilą" dla ostatniego elementu
 * sekwencji. Bez tego 236 wykonane 15 klatek temu nadal wywoływałoby special
 * przy przypadkowym naciśnięciu przycisku.
 */
const RECENT = 4;

// Wzorce w kolejności OD NAJSTARSZEGO do najnowszego. Tablice są budowane raz,
// przy imporcie modułu — leniwa budowa oznaczałaby, że pierwszy tick robi coś
// innego niż tysięczny (docs/02-DETERMINIZM.md §6.1).
const PAT_QCF = Int32Array.from([2, 3, 6]);
const PAT_QCB = Int32Array.from([2, 1, 4]);
const PAT_DP = Int32Array.from([6, 2, 3]);
const PAT_HCF = Int32Array.from([4, 1, 2, 3, 6]);
const PAT_HCB = Int32Array.from([6, 3, 2, 1, 4]);
const PAT_QCF2 = Int32Array.from([2, 3, 6, 2, 3, 6]);
const PAT_QCB2 = Int32Array.from([2, 1, 4, 2, 1, 4]);

/** Okno (w klatkach historii) dla każdego wzorca. Krótsze = mniej fałszywek. */
const WIN_QCF = 12;
const WIN_DP = 10;
const WIN_HC = 16;
const WIN_DOUBLE = 16;

// ---------------------------------------------------------------------------
// Historia kierunku
// ---------------------------------------------------------------------------

/** Kierunek numpad z surowego wejścia i facingu. */
export function dirOf(input: number, facing: number): number {
  return toNumpad(resolveSocd(input), facing);
}

/**
 * Dopisuje kierunek do historii. Indeks 0 to NAJNOWSZA klatka.
 *
 * Przesuwamy tablicę zamiast trzymać kursor liczony z numeru klatki: kursor
 * z `H_FRAME % DIR_HISTORY` działa tak samo, ale każdy odczyt historii wymaga
 * wtedy modulo i łatwo o pomyłkę o jeden przy resymulacji. 15 zapisów na klatkę
 * na gracza to koszt, który wolno tu ponieść.
 */
export function pushDir(w: Int32Array, b: number, dir: number): void {
  const base = b + P_DIR_HIST;
  for (let i = DIR_HISTORY - 1; i > 0; i--) w[base + i] = w[base + i - 1] as number;
  w[base] = dir;
}

/** Kierunek sprzed `age` klatek (0 = bieżąca). */
export function dirAt(w: Int32Array, b: number, age: number): number {
  if (age < 0 || age >= DIR_HISTORY) return 5;
  return w[b + P_DIR_HIST + age] as number;
}

// ---------------------------------------------------------------------------
// Ładowanie (charge)
// ---------------------------------------------------------------------------

/** Aktualizuje liczniki ładowania na podstawie bieżącego kierunku. */
export function updateCharge(w: Int32Array, b: number, dir: number): void {
  const back = dir === 1 || dir === 4 || dir === 7;
  const down = dir === 1 || dir === 2 || dir === 3;

  let cb = w[b + P_CHARGE_B] as number;
  cb = back ? (cb < CHARGE_CAP ? cb + 1 : CHARGE_CAP) : cb > CHARGE_DECAY ? cb - CHARGE_DECAY : 0;
  w[b + P_CHARGE_B] = cb;

  let cd = w[b + P_CHARGE_D] as number;
  cd = down ? (cd < CHARGE_CAP ? cd + 1 : CHARGE_CAP) : cd > CHARGE_DECAY ? cd - CHARGE_DECAY : 0;
  w[b + P_CHARGE_D] = cd;
}

// ---------------------------------------------------------------------------
// Dopasowanie wzorca
// ---------------------------------------------------------------------------

/**
 * Czy w historii jest sekwencja `pat`, w kolejności, w oknie `window` klatek.
 *
 * Idziemy od najnowszej klatki wstecz i zbijamy wzorzec od końca. Klatki
 * pomiędzy elementami wzorca są dozwolone (bez tego 236 wykonane szybciej niż
 * co klatkę nigdy by nie zadziałało), ale ostatni element musi być świeży —
 * inaczej stary ruch gałki „wisiałby" pod dowolnym przyciskiem.
 */
function matchPattern(w: Int32Array, b: number, pat: Int32Array, window: number): boolean {
  let pi = pat.length - 1;
  const need = pat[pi] as number;

  // ostatni element wzorca musi wypaść w ostatnich RECENT klatkach
  let start = -1;
  for (let age = 0; age < RECENT && age < window; age++) {
    if (dirAt(w, b, age) === need) {
      start = age;
      break;
    }
  }
  if (start < 0) return false;

  pi--;
  for (let age = start + 1; age < window && age < DIR_HISTORY; age++) {
    if (pi < 0) return true;
    if (dirAt(w, b, age) === (pat[pi] as number)) pi--;
  }
  return pi < 0;
}

/**
 * Czy gracz wykonał w tej klatce zadany motion input.
 * `MotionId.None` zawsze pasuje (ruch bez sekwencji).
 */
export function matchMotion(w: Int32Array, b: number, motion: number): boolean {
  switch (motion) {
    case MotionId.None:
      return true;
    case MotionId.QcF:
      return matchPattern(w, b, PAT_QCF, WIN_QCF);
    case MotionId.QcB:
      return matchPattern(w, b, PAT_QCB, WIN_QCF);
    case MotionId.Dp:
      return matchPattern(w, b, PAT_DP, WIN_DP);
    case MotionId.HcF:
      return matchPattern(w, b, PAT_HCF, WIN_HC);
    case MotionId.HcB:
      return matchPattern(w, b, PAT_HCB, WIN_HC);
    case MotionId.DoubleQcF:
      return matchPattern(w, b, PAT_QCF2, WIN_DOUBLE);
    case MotionId.DoubleQcB:
      return matchPattern(w, b, PAT_QCB2, WIN_DOUBLE);
    case MotionId.ChargeB:
      return (w[b + P_CHARGE_B] as number) >= CHARGE_FRAMES && isForward(dirAt(w, b, 0));
    case MotionId.ChargeD:
      return (w[b + P_CHARGE_D] as number) >= CHARGE_FRAMES && isUp(dirAt(w, b, 0));
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// Predykaty kierunku (numpad: 7 8 9 / 4 5 6 / 1 2 3)
// ---------------------------------------------------------------------------

export function isForward(dir: number): boolean {
  return dir === 3 || dir === 6 || dir === 9;
}

export function isBack(dir: number): boolean {
  return dir === 1 || dir === 4 || dir === 7;
}

export function isDown(dir: number): boolean {
  return dir === 1 || dir === 2 || dir === 3;
}

export function isUp(dir: number): boolean {
  return dir === 7 || dir === 8 || dir === 9;
}

/**
 * Czy kierunek wejścia spełnia wymaganie `MV_DIRECTION`.
 *
 * 5 w contencie znaczy „dowolny" — normal wywołuje się i w neutralu, i przy
 * chodzeniu. Pozostałe wartości wymagają dokładnego kierunku, z jednym
 * wyjątkiem: 2 akceptuje też 1 i 3, bo kucanie w przód/tył to nadal kucanie.
 */
export function dirMatches(required: number, dir: number): boolean {
  if (required === 5 || required === 0) return true;
  if (required === 2) return isDown(dir);
  return required === dir;
}

/** Facing gracza jako +1 / −1. */
export function facingOf(w: Int32Array, b: number): number {
  return (w[b + P_FACING] as number) < 0 ? -1 : 1;
}
