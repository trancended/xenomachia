// Model widoku — jedyne miejsce, w którym UI dotyka bufora.
//
// docs/01-ARCHITEKTURA.md §2 punkt 5: „Svelte czyta model widoku, nie surowy
// bufor". Powód nie jest estetyczny. Komponent, który czyta `words[base + 9]`,
// wiąże wygląd HUD-u z układem pamięci symulacji: zmiana layoutu przestaje być
// zmianą kontraktu, a staje się cichym błędem w pasku życia. Tutaj offsety
// występują RAZ, nazwane stałymi z `@xeno/proto`, i dalej idą już liczby.
//
// Model jest budowany na nowo przy każdym `sync()`. To jest świadoma alokacja:
// jesteśmy poza pętlą rollbacku (ta nie alokuje w ogóle), a mutowanie w miejscu
// obiektu, który trzyma `$state`, nie odpaliłoby reaktywności Svelte.
//
// UI NIE importuje `@xeno/content` — architektura dopuszcza tylko `proto ← ui`.
// Nazwy postaci, aren i ruchów przychodzą z zewnątrz jako zwykłe dane
// (`ContentInfo`), strukturalnie zgodne z metadanymi kompilatora contentu.

import {
  ADAPT_A_MAX,
  ADAPT_A_MIN,
  ADAPT_MAX,
  ADAPT_WEIGHTS,
  CH_SEG_COUNT,
  H_ARENA,
  H_FRAME,
  H_HITSTOP,
  H_PHASE,
  H_ROUND_INDEX,
  H_ROUND_TIMER,
  H_WINS_P0,
  H_WINS_P1,
  InvulnKind,
  MAX_PLAYERS,
  MV_ACTIVE,
  MV_ARMOR_END,
  MV_ARMOR_HITS,
  MV_ARMOR_START,
  MV_DAMAGE,
  MV_ENV_SENSITIVE,
  MV_INVULN_END,
  MV_INVULN_KIND,
  MV_INVULN_START,
  MV_ON_BLOCK,
  MV_ON_HIT,
  MV_RECOVERY,
  MV_REND,
  MV_STARTUP,
  MatchPhase,
  MoveEnvBit,
  P_ADAPT,
  P_ADAPT_A,
  P_ADRENALINE,
  P_ARMOR,
  P_CHAR,
  P_COMBO_DMG,
  P_COMBO_HITS,
  P_FACING,
  P_FRACTURES,
  P_HITSTOP,
  P_INVULN,
  P_MOVE_FRAME,
  P_MOVE_ID,
  P_POS_X,
  P_POS_Y,
  P_SEG_FLAGS,
  P_SEG_INTEGRITY,
  P_STATE,
  P_STATE_FLAGS,
  P_STATE_FRAME,
  P_STUN,
  P_SURGE,
  P_SURGE_STACK_MAX,
  P_VIT,
  P_VIT_MAX,
  PlayerState,
  Q_SHIFT,
  SG_INTEGRITY_MAX,
  SURGE_PER_BAR,
  SegmentFlag,
  StateFlag,
  TICK_HZ,
  charOffset,
  findCharIndex,
  moveOffset,
  segmentOffset,
} from '@xeno/proto';

// ---------------------------------------------------------------------------
// Dane contentu, które UI dostaje z zewnątrz (nazwy — bufor ich nie ma)
// ---------------------------------------------------------------------------

export type EnvAxis = 'G' | 'rho' | 'lambda' | 'T';
export const ENV_AXES: readonly EnvAxis[] = ['G', 'rho', 'lambda', 'T'];

export type EnvVec = Record<EnvAxis, number>;

export type CharacterInfo = {
  id: number;
  name: string;
  planet: string;
  segments: string[];
  moves: { id: string; name: string }[];
  native: EnvVec;
  tolerance: EnvVec;
  envSensitive: string[];
};

export type ArenaInfo = {
  id: number;
  /**
   * Pozycja rekordu w tablicy aren bufora contentu.
   *
   * NIE jest tym samym co `id` i nie wolno ich mylić: `H_ARENA` w stanie meczu
   * trzyma INDEKS (`sim/src/state.ts`: `arenaIndexOf(config.arenaId)`),
   * a `MatchConfig.arenaId` — identyfikator. Dopóki areny mają id 0, 1, 2, obie
   * liczby są równe i pomyłka nie daje żadnego objawu; Null Chamber ma id 7
   * przy indeksie 2 i to na nim wychodzi.
   */
  index: number;
  name: string;
  planet: string;
  env: EnvVec;
  forceAdaptOne: boolean;
};

export type ContentInfo = {
  characters: readonly CharacterInfo[];
  arenas: readonly ArenaInfo[];
};

// ---------------------------------------------------------------------------
// Model widoku
// ---------------------------------------------------------------------------

/**
 * Rozbicie współczynnika A na osie — GDD §13, ryzyko 5: „widoczny wskaźnik A
 * na HUD z rozbiciem per-oś (gracz musi rozumieć, dlaczego jest słabszy)".
 * Sama liczba 0.84 nie mówi nic; „G: 2.1σ poza tolerancją" mówi wszystko.
 */
export type AdaptAxisView = {
  axis: EnvAxis;
  /** Wartość osi w arenie i wartość natywna postaci. */
  env: number;
  native: number;
  tolerance: number;
  /** z = |E − N| / σ — o ile tolerancji postać jest poza domem. */
  z: number;
  /** Udział osi w Δ² (w · z²) i ten sam udział znormalizowany do 0..1. */
  weighted: number;
  share: number;
  /** A, gdyby TA oś była jedyną rozbieżnością. Pokazuje winowajcę wprost. */
  aIfOnly: number;
};

export type AdaptView = {
  /** A z symulacji (autorytatywne) albo z przewidywania na ekranie wyboru. */
  a: number;
  /** Δ — łączna rozbieżność. */
  delta: number;
  /** Ładunek ADAPT 0..100 i próg aklimatyzacji z GDD §4.5. */
  charge: number;
  chargePct: number;
  acclimated: boolean;
  /** Null Chamber i tryb turniejowy: A = 1.00 z definicji, nie z wyliczenia. */
  forced: boolean;
  axes: AdaptAxisView[];
};

export type SegmentView = {
  id: string;
  integrity: number;
  max: number;
  pct: number;
  fractured: boolean;
  severed: boolean;
  noRegen: boolean;
};

/** Okno klatek ruchu (invuln/armor) — kontrakt trzyma je 1-indeksowane. */
export type WindowView = { from: number; to: number; label: string };

export type MoveView = {
  index: number;
  id: string;
  name: string;
  frame: number;
  startup: number;
  active: number;
  recovery: number;
  onBlock: number;
  onHit: number;
  damage: number;
  rend: number;
  /** Faza, w której ruch jest w TEJ klatce — do licznika trybu treningowego. */
  phase: 'startup' | 'active' | 'recovery' | 'done';
  invuln: WindowView | null;
  armor: (WindowView & { hits: number }) | null;
  /** Nazwy bitów `MV_ENV_SENSITIVE` — co w tym ruchu skaluje A. */
  envSensitive: string[];
};

export type PlayerView = {
  index: number;
  charId: number;
  name: string;
  planet: string;
  vit: number;
  vitMax: number;
  vitPct: number;
  surge: number;
  /** Wypełnienie każdego z barów SURGE, 0..1. GDD §4.4: 3 bary, 4. za fraktury. */
  surgeBars: number[];
  adapt: AdaptView;
  segments: SegmentView[];
  fractures: number;
  adrenaline: number;
  stateName: string;
  stateFrame: number;
  stun: number;
  hitstop: number;
  armor: number;
  invulnKinds: string[];
  airborne: boolean;
  cornered: boolean;
  facing: number;
  x: number;
  y: number;
  combo: { hits: number; damage: number };
  move: MoveView | null;
};

export type MatchView = {
  frame: number;
  phase: number;
  phaseName: string;
  /** Komunikat na środku ekranu: ROUND 1 / KO / TIME / … albo pusty. */
  message: string;
  roundIndex: number;
  roundTimerFrames: number;
  roundTimerSeconds: number;
  wins: [number, number];
  hitstop: number;
  arena: ArenaInfo | null;
  players: PlayerView[];
};

// ---------------------------------------------------------------------------
// Pomocnicze
// ---------------------------------------------------------------------------

/** Q16.16 → float. Po tej stronie granicy float jest dozwolony (sim-api.ts). */
export function fromQ(v: number): number {
  return v / (1 << Q_SHIFT);
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

const PHASE_NAME: Readonly<Record<number, string>> = {
  [MatchPhase.Intro]: 'INTRO',
  [MatchPhase.Fight]: 'FIGHT',
  [MatchPhase.KO]: 'KO',
  [MatchPhase.RoundEnd]: 'ROUND END',
  [MatchPhase.MatchEnd]: 'MATCH END',
  [MatchPhase.Excision]: 'EXCISION',
};

const STATE_NAME: Readonly<Record<number, string>> = {
  [PlayerState.Idle]: 'idle',
  [PlayerState.WalkFwd]: 'walk',
  [PlayerState.WalkBack]: 'walk back',
  [PlayerState.Crouch]: 'crouch',
  [PlayerState.PreJump]: 'prejump',
  [PlayerState.Airborne]: 'air',
  [PlayerState.Landing]: 'landing',
  [PlayerState.DashFwd]: 'dash',
  [PlayerState.Backdash]: 'backdash',
  [PlayerState.Attack]: 'attack',
  [PlayerState.Blockstun]: 'blockstun',
  [PlayerState.Hitstun]: 'hitstun',
  [PlayerState.Knockdown]: 'knockdown',
  [PlayerState.Wakeup]: 'wakeup',
  [PlayerState.Brace]: 'brace',
  [PlayerState.Grabbed]: 'grabbed',
  [PlayerState.Grabbing]: 'grabbing',
  [PlayerState.Dead]: 'dead',
};

const INVULN_NAME: readonly [number, string][] = [
  [InvulnKind.Strike, 'strike'],
  [InvulnKind.Throw, 'throw'],
  [InvulnKind.Low, 'low'],
  [InvulnKind.High, 'high'],
];

const MOVE_ENV_NAME: readonly [number, string][] = [
  [MoveEnvBit.Range, 'range'],
  [MoveEnvBit.Damage, 'damage'],
  [MoveEnvBit.InvulnFrames, 'invuln frames'],
  [MoveEnvBit.Startup, 'startup'],
  [MoveEnvBit.Advance, 'advance'],
  [MoveEnvBit.Knockback, 'knockback'],
];

function bitNames(mask: number, table: readonly [number, string][]): string[] {
  const out: string[] = [];
  for (const [bit, name] of table) if ((mask & bit) !== 0) out.push(name);
  return out;
}

// ---------------------------------------------------------------------------
// Adaptacja — GDD §5.2
// ---------------------------------------------------------------------------

/**
 * Przewidywane A dla pary (postać, arena). Liczone we FLOATACH i wyłącznie
 * do POKAZANIA: autorytatywne A żyje w buforze (`P_ADAPT_A`, Q16.16) i to
 * jego pokazuje HUD w trakcie meczu. Ta funkcja obsługuje ekran wyboru,
 * na którym stanu meczu jeszcze nie ma.
 */
export function predictAdapt(char: CharacterInfo, arena: ArenaInfo | null): AdaptView {
  const axes: AdaptAxisView[] = [];
  let sum = 0;

  for (const axis of ENV_AXES) {
    const env = arena?.env[axis] ?? char.native[axis];
    const native = char.native[axis];
    const tolerance = char.tolerance[axis];
    const z = tolerance > 0 ? Math.abs(env - native) / tolerance : 0;
    const weighted = ADAPT_WEIGHTS[axis] * z * z;
    sum += weighted;
    axes.push({
      axis,
      env,
      native,
      tolerance,
      z,
      weighted,
      share: 0,
      aIfOnly: clamp(ADAPT_A_MAX - 0.15 * Math.sqrt(weighted), ADAPT_A_MIN, ADAPT_A_MAX),
    });
  }

  const delta = Math.sqrt(sum);
  for (const a of axes) a.share = sum > 0 ? a.weighted / sum : 0;

  const forced = arena?.forceAdaptOne === true;
  return {
    a: forced ? 1 : clamp(ADAPT_A_MAX - 0.15 * delta, ADAPT_A_MIN, ADAPT_A_MAX),
    delta: forced ? 0 : delta,
    charge: 0,
    chargePct: 0,
    acclimated: false,
    forced,
    axes,
  };
}

// ---------------------------------------------------------------------------
// Czytnik
// ---------------------------------------------------------------------------

/**
 * Czytnik modelu widoku. Trzyma bufor contentu i nazwy; `read()` dostaje słowa
 * stanu (snapshot z symulacji) i zwraca gotowy model.
 */
export class ViewModel {
  private readonly content: Int32Array;
  private readonly info: ContentInfo;
  /** charId → indeks rekordu w buforze contentu (liniowe szukanie raz). */
  private readonly charIndex = new Map<number, number>();

  constructor(content: Int32Array, info: ContentInfo) {
    this.content = content;
    this.info = info;
    for (const c of info.characters) {
      const idx = findCharIndex(content, c.id);
      if (idx >= 0) this.charIndex.set(c.id, idx);
    }
  }

  characterById(charId: number): CharacterInfo | null {
    return this.info.characters.find((c) => c.id === charId) ?? null;
  }

  arenaById(arenaId: number): ArenaInfo | null {
    return this.info.arenas.find((a) => a.id === arenaId) ?? null;
  }

  /**
   * Arena po INDEKSIE rekordu — tak, jak trzyma ją `H_ARENA`.
   *
   * Przed poprawką `read()` szukał po `id` i na Null Chamber (id 7, indeks 2)
   * nie znajdował NICZEGO. Skutek nie był widoczny jako błąd: HUD gubił nazwę
   * areny, a `predictAdapt(char, null)` podstawiał za środowisko WEKTOR NATYWNY
   * postaci, więc wskaźnik pokazywał Δ = 0 i pełną zgodność na każdej osi —
   * czyli dokładnie odwrotność prawdy, i to na jedynej arenie, gdzie A = 1.00
   * ma wynikać z zasady, a nie z wyliczenia. Wskaźnik, który kłamie zerem,
   * jest gorszy niż jego brak (GDD §13, ryzyko 5).
   */
  arenaByIndex(index: number): ArenaInfo | null {
    return this.info.arenas.find((a) => a.index === index) ?? null;
  }

  get characters(): readonly CharacterInfo[] {
    return this.info.characters;
  }

  get arenas(): readonly ArenaInfo[] {
    return this.info.arenas;
  }

  /** Cały model widoku dla jednej klatki. */
  read(words: Int32Array): MatchView {
    const phase = words[H_PHASE] ?? 0;
    const roundTimerFrames = Math.max(0, words[H_ROUND_TIMER] ?? 0);
    const roundIndex = words[H_ROUND_INDEX] ?? 0;
    const arena = this.arenaByIndex(words[H_ARENA] ?? 0);

    const players: PlayerView[] = [];
    for (let p = 0; p < MAX_PLAYERS; p++) players.push(this.readPlayer(words, p, arena));

    return {
      frame: words[H_FRAME] ?? 0,
      phase,
      phaseName: PHASE_NAME[phase] ?? `?${phase}`,
      message: message(phase, roundIndex, roundTimerFrames, players, [
        words[H_WINS_P0] ?? 0,
        words[H_WINS_P1] ?? 0,
      ]),
      roundIndex,
      roundTimerFrames,
      roundTimerSeconds: Math.ceil(roundTimerFrames / TICK_HZ),
      wins: [words[H_WINS_P0] ?? 0, words[H_WINS_P1] ?? 0],
      hitstop: words[H_HITSTOP] ?? 0,
      arena,
      players,
    };
  }

  private readPlayer(words: Int32Array, p: number, arena: ArenaInfo | null): PlayerView {
    const base = playerBaseOf(p);
    const at = (field: number): number => words[base + field] ?? 0;

    const charId = at(P_CHAR);
    const info = this.characterById(charId);
    const vitMax = Math.max(1, at(P_VIT_MAX));
    const vit = clamp(at(P_VIT), 0, vitMax);
    const surge = at(P_SURGE);
    const stacks = Math.max(1, at(P_SURGE_STACK_MAX));
    const flags = at(P_STATE_FLAGS);

    const surgeBars: number[] = [];
    for (let i = 0; i < stacks; i++) {
      surgeBars.push(clamp((surge - i * SURGE_PER_BAR) / SURGE_PER_BAR, 0, 1));
    }

    return {
      index: p,
      charId,
      name: info?.name ?? `char ${charId}`,
      planet: info?.planet ?? '',
      vit,
      vitMax,
      vitPct: vit / vitMax,
      surge,
      surgeBars,
      adapt: this.readAdapt(words, base, info, arena),
      segments: this.readSegments(words, base, charId, info),
      fractures: at(P_FRACTURES),
      adrenaline: at(P_ADRENALINE),
      stateName: STATE_NAME[at(P_STATE)] ?? `?${at(P_STATE)}`,
      stateFrame: at(P_STATE_FRAME),
      stun: at(P_STUN),
      hitstop: at(P_HITSTOP),
      armor: at(P_ARMOR),
      invulnKinds: bitNames(at(P_INVULN), INVULN_NAME),
      airborne: (flags & StateFlag.Airborne) !== 0,
      cornered: (flags & StateFlag.Cornered) !== 0,
      facing: at(P_FACING) < 0 ? -1 : 1,
      x: fromQ(at(P_POS_X)),
      y: fromQ(at(P_POS_Y)),
      combo: { hits: at(P_COMBO_HITS), damage: at(P_COMBO_DMG) },
      move: this.readMove(words, base, charId, info),
    };
  }

  /**
   * Frame data aktywnego ruchu gracza `p` — publiczne, bo czyta je licznik
   * trybu treningowego (`FrameMeter`). `null`, gdy gracz nie jest w ruchu.
   */
  moveOf(words: Int32Array, p: number): MoveView | null {
    const base = playerBaseOf(p);
    const charId = words[base + P_CHAR] ?? 0;
    return this.readMove(words, base, charId, this.characterById(charId));
  }

  /**
   * A pokazywane w meczu pochodzi z BUFORA, nie z przeliczenia we floatach —
   * inaczej HUD mówiłby graczowi coś innego, niż liczy symulacja. Z contentu
   * bierzemy tylko rozbicie na osie, bo bufor go nie ma (i nie musi mieć).
   */
  private readAdapt(
    words: Int32Array,
    base: number,
    info: CharacterInfo | null,
    arena: ArenaInfo | null,
  ): AdaptView {
    const charge = clamp(words[base + P_ADAPT] ?? 0, 0, ADAPT_MAX);
    const view = info === null ? emptyAdapt() : predictAdapt(info, arena);
    const a = fromQ(words[base + P_ADAPT_A] ?? 0);
    return {
      ...view,
      a: a > 0 ? a : view.a, // stan przed startem meczu ma 0 — pokaż przewidywanie
      charge,
      chargePct: charge / ADAPT_MAX,
      acclimated: ((words[base + P_STATE_FLAGS] ?? 0) & StateFlag.Acclimated) !== 0,
    };
  }

  private readSegments(
    words: Int32Array,
    base: number,
    charId: number,
    info: CharacterInfo | null,
  ): SegmentView[] {
    const ci = this.charIndex.get(charId);
    if (ci === undefined) return [];
    const charOff = charOffset(this.content, ci);
    const count = this.content[charOff + CH_SEG_COUNT] ?? 0;

    const out: SegmentView[] = [];
    for (let s = 0; s < count; s++) {
      const segOff = segmentOffset(this.content, charOff, s);
      const max = Math.max(1, this.content[segOff + SG_INTEGRITY_MAX] ?? 1);
      const cur = clamp(words[base + P_SEG_INTEGRITY + s] ?? 0, 0, max);
      const f = words[base + P_SEG_FLAGS + s] ?? 0;
      out.push({
        id: info?.segments[s] ?? `seg ${s}`,
        integrity: cur,
        max,
        pct: cur / max,
        fractured: (f & SegmentFlag.Fractured) !== 0,
        severed: (f & SegmentFlag.Severed) !== 0,
        noRegen: (f & SegmentFlag.NoRegen) !== 0,
      });
    }
    return out;
  }

  /**
   * Frame data aktywnego ruchu — serce overlaya treningowego. Liczby idą
   * z bufora contentu, więc pokazują to, czym gra symulacja, a nie to, co
   * ktoś przepisał do dokumentacji.
   */
  private readMove(
    words: Int32Array,
    base: number,
    charId: number,
    info: CharacterInfo | null,
  ): MoveView | null {
    const id = words[base + P_MOVE_ID] ?? -1;
    if (id < 0) return null;
    const ci = this.charIndex.get(charId);
    if (ci === undefined) return null;

    const charOff = charOffset(this.content, ci);
    const off = moveOffset(this.content, charOff, id);
    const at = (field: number): number => this.content[off + field] ?? 0;

    const startup = at(MV_STARTUP);
    const active = at(MV_ACTIVE);
    const recovery = at(MV_RECOVERY);
    const frame = words[base + P_MOVE_FRAME] ?? 0;

    const invulnStart = at(MV_INVULN_START);
    const armorHits = at(MV_ARMOR_HITS);
    const meta = info?.moves[id];

    return {
      index: id,
      id: meta?.id ?? `#${id}`,
      name: meta?.name ?? `ruch ${id}`,
      frame,
      startup,
      active,
      recovery,
      onBlock: at(MV_ON_BLOCK),
      onHit: at(MV_ON_HIT),
      damage: at(MV_DAMAGE),
      rend: at(MV_REND),
      phase:
        frame < startup ? 'startup' : frame < startup + active ? 'active' : frame < startup + active + recovery ? 'recovery' : 'done',
      // `MV_INVULN_START = 0` znaczy „brak" — to jest w kontrakcie, bo okna
      // są 1-indeksowane (i1 = pierwsza klatka ruchu).
      invuln:
        invulnStart > 0
          ? {
              from: invulnStart,
              to: at(MV_INVULN_END),
              label: bitNames(at(MV_INVULN_KIND), INVULN_NAME).join('+') || 'invuln',
            }
          : null,
      armor: armorHits > 0 ? { from: at(MV_ARMOR_START), to: at(MV_ARMOR_END), hits: armorHits, label: 'armor' } : null,
      envSensitive: bitNames(at(MV_ENV_SENSITIVE), MOVE_ENV_NAME),
    };
  }
}

function emptyAdapt(): AdaptView {
  return { a: 1, delta: 0, charge: 0, chargePct: 0, acclimated: false, forced: false, axes: [] };
}

/**
 * Offset bloku gracza. `playerBase()` z kontraktu robi to samo; powtarzamy
 * podpis lokalnie tylko po to, żeby nie mieszać importu funkcji z importem
 * stałych w gorącym miejscu — patrz `@xeno/proto/layout.ts`.
 */
function playerBaseOf(p: number): number {
  return PLAYERS_OFFSET + p * PLAYER_STRIDE;
}

// Importowane osobno, żeby powyższa funkcja nie wołała nic w pętli klatki.
import { OFF_PLAYERS as PLAYERS_OFFSET, PLAYER_SIZE as PLAYER_STRIDE } from '@xeno/proto';

// ---------------------------------------------------------------------------
// Komunikaty
// ---------------------------------------------------------------------------

function message(
  phase: number,
  roundIndex: number,
  timer: number,
  players: readonly PlayerView[],
  wins: readonly [number, number],
): string {
  switch (phase) {
    case MatchPhase.Intro:
      return `ROUND ${roundIndex + 1}`;
    case MatchPhase.KO:
      // Czas skończony przy obu żywych = TIME, nie KO. Rozróżnienie jest
      // widoczne dla gracza i musi się zgadzać z warunkiem zwycięstwa (GDD §7).
      return timer <= 0 && players.every((p) => p.vit > 0) ? 'TIME' : 'KO';
    case MatchPhase.RoundEnd:
      return 'ROUND END';
    // Samo „MATCH" nie mówi, kto wygrał — a to jest jedyna informacja, po którą
    // gracz patrzy na ten ekran. Remis 2:2 jest możliwy (podwójne KO daje punkt
    // obu), więc trzeba go nazwać, a nie zgadywać.
    case MatchPhase.MatchEnd: {
      if (wins[0] === wins[1]) return 'DRAW';
      const winner = players[wins[0] > wins[1] ? 0 : 1];
      return winner === undefined ? 'MATCH' : `${winner.name} WINS`;
    }
    case MatchPhase.Excision:
      return 'EXCISION';
    default:
      return '';
  }
}

// ---------------------------------------------------------------------------
// Licznik klatek trybu treningowego (docs/05-RENDER.md §8)
//
// Mierzy PER TICK, nie per ramkę renderowania. To jest różnica merytoryczna,
// nie optymalizacyjna: przy dławionej ramce symulacja robi dwa kroki, a licznik
// klatkowy, który obudzi się raz, pokaże przewagę mniejszą o jeden — czyli
// dokładnie tę liczbę, dla której gracz otwiera tryb treningowy.
//
// Wejście czytamy z `P_INPUT_CUR`, a nie z klawiatury: w buforze leży to, co
// symulacja NAPRAWDĘ zobaczyła (po SOCD i po rozwinięciu makr). Historia wejść
// pokazująca coś innego niż stan gry byłaby gorsza niż jej brak.
// ---------------------------------------------------------------------------

import { P_INPUT_CUR, formatInput } from '@xeno/proto';

/** Ile pozycji historii wejść trzymamy na gracza. */
export const INPUT_HISTORY_LEN = 20;

export type InputEntry = {
  /** Klatka symulacji, w której wejście się pojawiło. */
  frame: number;
  /** Notacja numpad + przyciski, np. `6H`, `2LM`. */
  text: string;
  /** Ile klatek trzymane (kolejne identyczne klatki zwijają się w jeden wpis). */
  hold: number;
};

export type MeterPlayerView = {
  index: number;
  move: string;
  startup: number;
  active: number;
  recovery: number;
  frame: number;
  phase: MoveView['phase'] | 'none';
  onBlock: number;
  onHit: number;
  /**
   * Zmierzona przewaga klatkowa: różnica między klatką, w której gracz odzyskał
   * możliwość działania, a tą samą klatką przeciwnika. Dodatnia = ruszasz pierwszy.
   * `null`, dopóki obaj nie odzyskali kontroli choć raz.
   */
  advantage: number | null;
  actionable: boolean;
  history: InputEntry[];
};

export type MeterView = {
  frame: number;
  players: MeterPlayerView[];
};

/** Stany, w których gracz może wydać nową komendę. */
const ACTIONABLE: readonly number[] = [
  PlayerState.Idle,
  PlayerState.WalkFwd,
  PlayerState.WalkBack,
  PlayerState.Crouch,
];

function isActionable(state: number): boolean {
  return ACTIONABLE.includes(state);
}

export class FrameMeter {
  private readonly vm: ViewModel;
  private readonly actionableAt: number[] = [-1, -1];
  private readonly wasActionable: boolean[] = [false, false];
  private readonly advantage: (number | null)[] = [null, null];
  private readonly history: InputEntry[][] = [[], []];
  private lastFrame = -1;

  constructor(vm: ViewModel) {
    this.vm = vm;
  }

  reset(): void {
    for (let p = 0; p < MAX_PLAYERS; p++) {
      this.actionableAt[p] = -1;
      this.wasActionable[p] = false;
      this.advantage[p] = null;
      this.history[p] = [];
    }
    this.lastFrame = -1;
  }

  /** Jeden krok pomiaru. Wołane raz na `sim.tick()`, PO ticku. */
  tick(words: Int32Array): void {
    const frame = words[H_FRAME] ?? 0;
    // Powtórzony numer klatki znaczy, że ktoś zawołał nas dwa razy na tę samą
    // klatkę (albo po restore z rollbacku) — pomiar wtedy nie ma sensu.
    if (frame === this.lastFrame) return;
    if (frame < this.lastFrame) this.reset();
    this.lastFrame = frame;

    let justBecame = false;
    for (let p = 0; p < MAX_PLAYERS; p++) {
      const base = PLAYERS_OFFSET + p * PLAYER_STRIDE;
      const act = isActionable(words[base + P_STATE] ?? 0);
      if (act && !this.wasActionable[p]) {
        this.actionableAt[p] = frame;
        justBecame = true;
      }
      this.wasActionable[p] = act;
      this.pushInput(p, frame, words[base + P_INPUT_CUR] ?? 0, words[base + P_FACING] ?? 1);
    }

    if (justBecame && this.wasActionable[0] === true && this.wasActionable[1] === true) {
      const a0 = this.actionableAt[0] ?? -1;
      const a1 = this.actionableAt[1] ?? -1;
      if (a0 >= 0 && a1 >= 0) {
        this.advantage[0] = a1 - a0;
        this.advantage[1] = a0 - a1;
      }
    }
  }

  private pushInput(p: number, frame: number, input: number, facing: number): void {
    const list = this.history[p] as InputEntry[];
    const text = formatInput(input, facing < 0 ? -1 : 1);
    const last = list[list.length - 1];
    if (last !== undefined && last.text === text) {
      last.hold++;
      return;
    }
    list.push({ frame, text, hold: 1 });
    if (list.length > INPUT_HISTORY_LEN) list.shift();
  }

  /** Model widoku licznika. Alokuje — wołane raz na ramkę renderowania. */
  view(words: Int32Array): MeterView {
    const players: MeterPlayerView[] = [];
    for (let p = 0; p < MAX_PLAYERS; p++) {
      const base = PLAYERS_OFFSET + p * PLAYER_STRIDE;
      const move = this.vm.moveOf(words, p);
      players.push({
        index: p,
        move: move?.name ?? '—',
        startup: move?.startup ?? 0,
        active: move?.active ?? 0,
        recovery: move?.recovery ?? 0,
        frame: move?.frame ?? 0,
        phase: move?.phase ?? 'none',
        onBlock: move?.onBlock ?? 0,
        onHit: move?.onHit ?? 0,
        advantage: this.advantage[p] ?? null,
        actionable: isActionable(words[base + P_STATE] ?? 0),
        history: (this.history[p] as InputEntry[]).slice(),
      });
    }
    return { frame: words[H_FRAME] ?? 0, players };
  }
}
