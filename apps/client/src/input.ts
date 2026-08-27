// Wejście klienta: klawiatura (dwóch graczy na jednej klawiaturze) + Gamepad API.
//
// REGUŁA NADRZĘDNA (docs/01-ARCHITEKTURA.md §2):
// handler `keydown`/`keyup` NIE ZAPISUJE STANU GRY i nie zapisuje nawet stanu
// „trzymany klawisz". Odkłada wyłącznie bit do EDGE BUFFERA (`pendingDown` /
// `pendingUp`), a konsumuje go `sample()` wołane tuż przed `sim.tick()`.
// Zapis w handlerze znaczyłby, że ta sama klatka raz widzi wciśnięcie, a raz
// nie — niedeterminizm wejścia, najgorszy do złapania.
//
// Gamepad API wymaga POLLINGU: `navigator.getGamepads()` czytamy raz na ramkę
// (`poll()`), inaczej stan jest nieaktualny. To jest znane +1 klatki opóźnienia
// przeglądarki (GDD §13 ryzyko 6) i nie da się go tu usunąć.

import { InputBit } from '@xeno/proto';

// ---------------------------------------------------------------------------
// Akcje i przypisania
// ---------------------------------------------------------------------------

/** Akcje w kolejności wyświetlania w menu. Kolejność jest tylko kosmetyczna. */
export const ACTIONS = ['up', 'down', 'left', 'right', 'L', 'M', 'H', 'R', 'grab', 'brace', 'taunt'] as const;
export type Action = (typeof ACTIONS)[number];

export const ACTION_BIT: Readonly<Record<Action, number>> = {
  up: InputBit.Up,
  down: InputBit.Down,
  left: InputBit.Left,
  right: InputBit.Right,
  L: InputBit.L,
  M: InputBit.M,
  H: InputBit.H,
  R: InputBit.R,
  grab: InputBit.Grab,
  brace: InputBit.Brace,
  taunt: InputBit.Taunt,
};

/** Przypisanie klawiszy jednego gracza: akcja → lista `KeyboardEvent.code`. */
export type Bindings = Record<Action, string[]>;

/**
 * Domyślne przypisania. Dwie listy na akcję u gracza 2, bo klawiatury laptopowe
 * nie mają bloku numerycznego — bez alternatywy drugi gracz nie miałby przycisków.
 */
export function defaultBindings(): [Bindings, Bindings] {
  const p0: Bindings = {
    up: ['KeyW'],
    down: ['KeyS'],
    left: ['KeyA'],
    right: ['KeyD'],
    L: ['KeyF'],
    M: ['KeyG'],
    H: ['KeyH'],
    R: ['KeyT'],
    grab: ['KeyV'],
    brace: ['KeyB'],
    taunt: ['KeyQ'],
  };
  const p1: Bindings = {
    up: ['ArrowUp'],
    down: ['ArrowDown'],
    left: ['ArrowLeft'],
    right: ['ArrowRight'],
    L: ['Numpad1', 'KeyJ'],
    M: ['Numpad2', 'KeyK'],
    H: ['Numpad3', 'KeyL'],
    R: ['Numpad5', 'KeyI'],
    grab: ['Numpad4', 'KeyU'],
    brace: ['Numpad6', 'KeyO'],
    taunt: ['Numpad0', 'KeyP'],
  };
  return [p0, p1];
}

const STORAGE_KEY = 'xenomachia.bindings.v1';

/** Przypisania z `localStorage` albo domyślne. Błędny wpis = domyślne, bez wyjątku. */
export function loadBindings(): [Bindings, Bindings] {
  const def = defaultBindings();
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (raw === null || raw === undefined) return def;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 2) return def;
    for (let p = 0; p < 2; p++) {
      const src = parsed[p] as Partial<Record<Action, unknown>>;
      const dst = def[p] as Bindings;
      for (const a of ACTIONS) {
        const codes = src?.[a];
        if (Array.isArray(codes) && codes.every((c) => typeof c === 'string') && codes.length > 0) {
          dst[a] = codes as string[];
        }
      }
    }
    return def;
  } catch {
    return def;
  }
}

export function saveBindings(b: readonly [Bindings, Bindings]): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(b));
  } catch {
    // brak localStorage (tryb prywatny) nie może wywalić gry
  }
}

// ---------------------------------------------------------------------------
// Gamepad
// ---------------------------------------------------------------------------

/** Martwa strefa gałki — poniżej niej oś nie daje kierunku. */
const STICK_DEADZONE = 0.5;

/** Przyciski pada: 0/1/2/3 → L/M/H/R, 4/5 → Grab/Brace, 9 → Taunt. */
const PAD_BUTTON_BIT: readonly number[] = [
  InputBit.L,
  InputBit.M,
  InputBit.H,
  InputBit.R,
  InputBit.Grab,
  InputBit.Brace,
];

function padMask(pad: Gamepad | null): number {
  if (pad === null || !pad.connected) return 0;
  let m = 0;
  for (let i = 0; i < PAD_BUTTON_BIT.length; i++) {
    if (pad.buttons[i]?.pressed === true) m |= PAD_BUTTON_BIT[i] as number;
  }
  // D-pad (standard mapping: 12 góra, 13 dół, 14 lewo, 15 prawo)
  if (pad.buttons[12]?.pressed === true) m |= InputBit.Up;
  if (pad.buttons[13]?.pressed === true) m |= InputBit.Down;
  if (pad.buttons[14]?.pressed === true) m |= InputBit.Left;
  if (pad.buttons[15]?.pressed === true) m |= InputBit.Right;

  const ax = pad.axes[0] ?? 0;
  const ay = pad.axes[1] ?? 0;
  if (ax <= -STICK_DEADZONE) m |= InputBit.Left;
  if (ax >= STICK_DEADZONE) m |= InputBit.Right;
  if (ay <= -STICK_DEADZONE) m |= InputBit.Up;
  if (ay >= STICK_DEADZONE) m |= InputBit.Down;
  return m & 0xffff;
}

// ---------------------------------------------------------------------------
// Czytnik
// ---------------------------------------------------------------------------

export type KeyCapture = (code: string) => void;

export class InputReader {
  private bindings: [Bindings, Bindings];
  /** code → [maska gracza 0, maska gracza 1]; budowane z `bindings`. */
  private map = new Map<string, [number, number]>();

  private readonly held: [number, number] = [0, 0];
  private readonly pendingDown: [number, number] = [0, 0];
  private readonly pendingUp: [number, number] = [0, 0];
  private readonly pad: [number, number] = [0, 0];

  /** Przechwycenie następnego klawisza (ekran przypisań). */
  private capture: KeyCapture | null = null;

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (e.repeat) return;
    if (this.capture !== null) {
      const fn = this.capture;
      this.capture = null;
      e.preventDefault();
      fn(e.code);
      return;
    }
    const m = this.map.get(e.code);
    if (m === undefined) return;
    e.preventDefault();
    this.pendingDown[0] |= m[0];
    this.pendingDown[1] |= m[1];
  };

  private readonly onKeyUp = (e: KeyboardEvent): void => {
    const m = this.map.get(e.code);
    if (m === undefined) return;
    e.preventDefault();
    this.pendingUp[0] |= m[0];
    this.pendingUp[1] |= m[1];
  };

  /** Utrata fokusu = puszczenie wszystkiego. Inaczej postać biegnie w ścianę. */
  private readonly onBlur = (): void => {
    this.pendingUp[0] |= this.held[0] | this.pendingDown[0];
    this.pendingUp[1] |= this.held[1] | this.pendingDown[1];
  };

  constructor(bindings: [Bindings, Bindings]) {
    this.bindings = bindings;
    this.rebuild();
  }

  attach(target: Window = window): void {
    target.addEventListener('keydown', this.onKeyDown);
    target.addEventListener('keyup', this.onKeyUp);
    target.addEventListener('blur', this.onBlur);
  }

  detach(target: Window = window): void {
    target.removeEventListener('keydown', this.onKeyDown);
    target.removeEventListener('keyup', this.onKeyUp);
    target.removeEventListener('blur', this.onBlur);
  }

  getBindings(): [Bindings, Bindings] {
    return this.bindings;
  }

  setBindings(b: [Bindings, Bindings]): void {
    this.bindings = b;
    this.rebuild();
    saveBindings(b);
  }

  /** Przypisuje `code` do akcji gracza `p` (zastępuje poprzednie przypisanie). */
  bind(p: number, action: Action, code: string): void {
    const b = this.bindings[p === 0 ? 0 : 1];
    b[action] = [code];
    this.rebuild();
    saveBindings(this.bindings);
  }

  /** Następny wciśnięty klawisz trafi do `fn` zamiast do bufora wejścia. */
  captureNext(fn: KeyCapture | null): void {
    this.capture = fn;
  }

  get capturing(): boolean {
    return this.capture !== null;
  }

  private rebuild(): void {
    this.map.clear();
    for (let p = 0; p < 2; p++) {
      const b = this.bindings[p === 0 ? 0 : 1];
      for (const a of ACTIONS) {
        for (const code of b[a]) {
          const cur = this.map.get(code) ?? [0, 0];
          cur[p === 0 ? 0 : 1] |= ACTION_BIT[a];
          this.map.set(code, cur);
        }
      }
    }
  }

  /** Polling padów — RAZ na ramkę renderowania, przed pętlą ticków. */
  poll(): void {
    const pads = navigator.getGamepads?.() ?? [];
    this.pad[0] = padMask(pads[0] ?? null);
    this.pad[1] = padMask(pads[1] ?? null);
  }

  /**
   * Wejście gracza `p` na NAJBLIŻSZY tick. Wołane tuż przed `sim.tick()`,
   * raz na tick — konsumuje edge buffer.
   *
   * Klawisz wciśnięty i puszczony między dwiema klatkami (tap krótszy niż 16 ms)
   * musi przeżyć dokładnie jedną klatkę: puszczenie z tej samej ramki, w której
   * było wciśnięcie, przenosimy na następny `sample()`. Bez tego gubi się co
   * drugi szybki jab, a wina wygląda na wine symulacji.
   */
  sample(p: number): number {
    const i = p === 0 ? 0 : 1;
    const down = this.pendingDown[i];
    const up = this.pendingUp[i];

    this.held[i] |= down;
    const release = up & ~down;
    this.held[i] &= ~release;

    this.pendingDown[i] = 0;
    this.pendingUp[i] = up & down; // puszczenie odłożone o jedną klatkę

    return (this.held[i] | this.pad[i]) & 0xffff;
  }

  /** Podgląd bez konsumpcji — do UI. Nie wolno tym karmić symulacji. */
  peek(p: number): number {
    const i = p === 0 ? 0 : 1;
    return (this.held[i] | this.pendingDown[i] | this.pad[i]) & 0xffff;
  }
}
