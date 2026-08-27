// KONTRAKT — układ bufora stanu symulacji.
//
// Cały stan meczu to jeden ArrayBuffer widziany jako Int32Array. Snapshot to
// buffer.slice(0), checksum to FNV-1a po bajtach, rollback to restore + N ticków.
// Powód: rollback robi do 8 resymulacji w jednej ramce; stan w obiektach oznacza
// alokacje i pracę GC w środku budżetu 16.6 ms. Patrz docs/01-ARCHITEKTURA.md §3.
//
// ZASADY:
//   * wszystkie wartości ułamkowe są w Q16.16 (oznaczone /*Q*/),
//   * pola dopisujemy WYŁĄCZNIE na końcu bloku i podbijamy LAYOUT_VERSION,
//   * w buforze nie ma czasu ściennego, identyfikatorów sesji ani niczego,
//     czego symulacja nie czyta.

import { MAX_PLAYERS, MAX_PROJECTILES, MAX_SEGMENTS, MAX_SWARM, DIR_HISTORY } from './constants.ts';

// ---------------------------------------------------------------------------
// Nagłówek (16 słów)
// ---------------------------------------------------------------------------

export const H_FRAME = 0; // numer klatki symulacji od startu rundy
export const H_RNG = 1; // stan xorshift32 — musi być w buforze, bo rollback go cofa
export const H_PHASE = 2; // MatchPhase
export const H_PHASE_TIMER = 3;
export const H_ROUND_TIMER = 4; // klatki do końca rundy
export const H_ROUND_INDEX = 5;
export const H_WINS_P0 = 6;
export const H_WINS_P1 = 7;
export const H_HITSTOP = 8; // globalne zamrożenie klatek (GDD: część mechaniki, nie efekt)
/**
 * **INDEKS** areny w buforze contentu — nie jej `arenaId`.
 *
 * `MatchConfig.arenaId` to identyfikator z pliku areny; `createState` przepuszcza
 * go przez `arenaIndexOf()` i zapisuje tutaj pozycję w tablicy. Przy id 0/1/2
 * obie liczby są równe i pomyłki nie widać — Null Chamber ma id **7** przy
 * indeksie **2** i dopiero tam wychodzi.
 *
 * Kosztowało to usterkę w HUD-zie (2026-08-24): `ViewModel` szukał areny po id,
 * nie znajdował Null Chamber, a `predictAdapt(char, null)` podstawiał za
 * środowisko wektor natywny postaci — więc wskaźnik A pokazywał Δ = 0 i pełną
 * zgodność na każdej osi. Odwrotność prawdy, na jedynej arenie, gdzie A = 1.00
 * wynika z zasady, a nie z przypadku. Wskaźnik kłamiący zerem jest gorszy niż
 * jego brak, a to jest dokładnie ten wskaźnik z GDD §13 ryzyko 5.
 *
 * Używaj `H_ARENA_INDEX`. `H_ARENA` zostaje jako alias, bo nazwa kłamie.
 */
export const H_ARENA_INDEX = 9;

/** @deprecated Nazwa sugeruje id, a pole trzyma indeks. Używaj `H_ARENA_INDEX`. */
export const H_ARENA = H_ARENA_INDEX;
export const H_CAM_X = 10; /*Q*/ // kamera jest w symulacji, bo ogranicza ruch graczy
export const H_CAM_Y = 11; /*Q*/
export const H_CAM_ZOOM = 12; /*Q*/
export const H_FLAGS = 13;
export const H_SLOWMO = 14; /*Q*/ // 1.0 = normalnie; Excision zwalnia symulację
export const H_HITSPARK_SEQ = 15; // rosnący licznik zdarzeń trafienia — render czyta, sim tylko zwiększa

export const HEADER_SIZE = 16;

// ---------------------------------------------------------------------------
// Blok gracza (80 słów × 2)
// ---------------------------------------------------------------------------

export const P_POS_X = 0; /*Q*/
export const P_POS_Y = 1; /*Q*/ // 0 = podłoga, wartości ujemne = w górę
export const P_VEL_X = 2; /*Q*/
export const P_VEL_Y = 3; /*Q*/
export const P_FACING = 4; // +1 / -1
export const P_STATE = 5; // PlayerState
export const P_STATE_FRAME = 6; // klatka w bieżącym stanie
export const P_STATE_FLAGS = 7; // bitmaska StateFlag
export const P_CHAR = 8; // charId z bufora contentu
export const P_VIT = 9;
export const P_VIT_MAX = 10;
export const P_SURGE = 11;
export const P_ADAPT = 12; // 0..100, ładuje się tylko na wrogim środowisku
export const P_ADAPT_A = 13; /*Q*/ // współczynnik A z GDD §5.2, clamp 0.80..1.15
export const P_STUN = 14; // hitstun / blockstun — klatki pozostałe
export const P_HITSTOP = 15; // hitstop indywidualny (trafiony i trafiający mogą mieć różny)
export const P_STUN_KIND = 16; // StunKind
export const P_COMBO_HITS = 17;
export const P_COMBO_DMG = 18;
export const P_COMBO_SCALE = 19; /*Q*/ // bieżące S(n) z GDD §6
export const P_PRORATION = 20; /*Q*/ // P_start startera
export const P_JUGGLE = 21;
export const P_AIR_JUMPS = 22; // pozostałe skoki w powietrzu
export const P_AIR_DASHES = 23;
export const P_MOVE_ID = 24; // indeks aktywnego ruchu w buforze contentu, -1 = brak
export const P_MOVE_FRAME = 25;
export const P_HIT_MASK = 26; // kogo już trafił ten ruch (żeby nie trafiał dwa razy)
export const P_ARMOR = 27; // pozostałe trafienia armoru
export const P_INVULN = 28; // bitmaska InvulnKind
export const P_BLOCK_KIND = 29; // BlockKind — co gracz blokuje w tej klatce
export const P_PUSH_W = 30; /*Q*/ // pushbox
export const P_PUSH_H = 31; /*Q*/
export const P_RESOURCE0 = 32; // zasób własny postaci (Mass / Lift / Biomass / …)
export const P_RESOURCE1 = 33;
export const P_FRACTURES = 34; // liczba sfrakturowanych segmentów
export const P_ADRENALINE = 35; // stacki Adrenaline (GDD §4.3)
export const P_SURGE_STACK_MAX = 36; // 3 bazowo, +1 za dwie fraktury
export const P_THROW_TECH = 37; // okno na break rzutu
export const P_CHARGE_B = 38; // ładowanie tyłu (charge moves)
export const P_CHARGE_D = 39; // ładowanie dołu
export const P_INPUT_CUR = 40; // wejście z tej klatki (po rozstrzygnięciu SOCD)
export const P_INPUT_PREV = 41;
export const P_SEVER_USED = 42; // Sever Art zużyty w tej rundzie
export const P_EXCISION_READY = 43;
export const P_WALL_DIST = 44; /*Q*/ // odległość do ściany — potrzebna do wallsplatu
export const P_LAST_HIT_SEG = 45; // segment trafiony ostatnio (render czyta do błysku)

/** Historia kierunków do rozpoznawania motion inputów (236, 623, 41236…). */
export const P_DIR_HIST = 46; // DIR_HISTORY słów: 46..61

/** Integrity segmentów morfologii (GDD §4.2). */
export const P_SEG_INTEGRITY = P_DIR_HIST + DIR_HISTORY; // 62..67

/** Bitmaski stanu segmentów (fraktura, debuffy). */
export const P_SEG_FLAGS = P_SEG_INTEGRITY + MAX_SEGMENTS; // 68..73

// ---------------------------------------------------------------------------
// Słowa 74–79: akumulatory i timery, których pierwsza wersja kontraktu nie
// przewidziała. Zgłoszone dwukrotnie przez wątek symulacji, przeniesione tutaj
// 2026-08-24 z `sim/src/slots.ts`.
//
// Powód istnienia: ADAPT i SURGE są w kontrakcie liczbami CAŁKOWITYMI (0..100
// i 0..300), a przyrastają o wartości ułamkowe. Bez akumulatora trzeba by albo
// zaokrąglać co klatkę — i wtedy zasób przy małym przyroście nie rośnie NIGDY —
// albo trzymać go w Q16.16 i skłamać renderowi o jednostce.
//
// Nie jest to zmiana rozmiaru bufora: te słowa zawsze istniały jako zera.
// Ale layout ma być opisany w JEDNYM miejscu, a nie w połowie tutaj i w połowie
// w pakiecie, który go czyta.
// ---------------------------------------------------------------------------

/** Ułamkowa część ADAPT (Q16.16). */
export const P_ADAPT_FRAC = 74;
/** Klatki pozostałej Acclimation (GDD §4.5: 8 s z A = 1.0). */
export const P_ACCLIM_TIMER = 75;
/** Ułamkowa część SURGE (Q16.16). */
export const P_SURGE_FRAC = 76;
/** Klatki pozostałego installa (Apex Predator — GDD §8.2). */
export const P_INSTALL_TIMER = 77;
/** Klatki okna podwójnego tapnięcia (dash). */
export const P_TAP_TIMER = 78;
/** Kierunek ostatniego tapnięcia: 6 = przód, 4 = tył, 0 = brak. */
export const P_TAP_DIR = 79;

export const PLAYER_SIZE = 80; // komplet — rezerwy już nie ma

// ---------------------------------------------------------------------------
// Pociski (12 słów × 16)
// ---------------------------------------------------------------------------

export const PR_ACTIVE = 0;
export const PR_OWNER = 1;
export const PR_TYPE = 2;
export const PR_POS_X = 3; /*Q*/
export const PR_POS_Y = 4; /*Q*/
export const PR_VEL_X = 5; /*Q*/
export const PR_VEL_Y = 6; /*Q*/
export const PR_LIFE = 7;
export const PR_HITS = 8; // pozostałe trafienia (pociski wielokrotne / odbicia)
export const PR_W = 9; /*Q*/
export const PR_H = 10; /*Q*/
export const PR_FLAGS = 11;

export const PROJECTILE_SIZE = 12;

// ---------------------------------------------------------------------------
// Rój (6 słów × 48) — NNIX. Pozycje są w symulacji, bo tworzą hurtboxy.
// ---------------------------------------------------------------------------

export const SW_ACTIVE = 0;
export const SW_POS_X = 1; /*Q*/
export const SW_POS_Y = 2; /*Q*/
export const SW_VEL_X = 3; /*Q*/
export const SW_VEL_Y = 4; /*Q*/
export const SW_FLAGS = 5;

export const SWARM_SIZE = 6;

// ---------------------------------------------------------------------------
// Offsety bloków w buforze
// ---------------------------------------------------------------------------

export const OFF_HEADER = 0;
export const OFF_PLAYERS = OFF_HEADER + HEADER_SIZE;
export const OFF_PROJECTILES = OFF_PLAYERS + PLAYER_SIZE * MAX_PLAYERS;
export const OFF_SWARM = OFF_PROJECTILES + PROJECTILE_SIZE * MAX_PROJECTILES;

/** Rozmiar całego stanu w słowach 32-bitowych. */
export const STATE_WORDS = OFF_SWARM + SWARM_SIZE * MAX_SWARM;

/** Rozmiar całego stanu w bajtach (≈ 2.6 kB — snapshot to jedna kopia tyle). */
export const STATE_BYTES = STATE_WORDS * 4;

// ---------------------------------------------------------------------------
// Adresowanie — jedyny dozwolony sposób dostania się do pola
// ---------------------------------------------------------------------------

export function playerBase(p: number): number {
  return OFF_PLAYERS + p * PLAYER_SIZE;
}

export function projectileBase(i: number): number {
  return OFF_PROJECTILES + i * PROJECTILE_SIZE;
}

export function swarmBase(i: number): number {
  return OFF_SWARM + i * SWARM_SIZE;
}

// ---------------------------------------------------------------------------
// Wyliczenia (jako `as const`, NIE `enum` — stripowanie typów w Node nie
// obsługuje enumów; lekcja z monster_slayer)
// ---------------------------------------------------------------------------

export const MatchPhase = {
  Intro: 0,
  Fight: 1,
  KO: 2,
  RoundEnd: 3,
  MatchEnd: 4,
  Excision: 5,
} as const;
export type MatchPhase = (typeof MatchPhase)[keyof typeof MatchPhase];

export const PlayerState = {
  Idle: 0,
  WalkFwd: 1,
  WalkBack: 2,
  Crouch: 3,
  PreJump: 4,
  Airborne: 5,
  Landing: 6,
  DashFwd: 7,
  Backdash: 8,
  Attack: 9,
  Blockstun: 10,
  Hitstun: 11,
  Knockdown: 12,
  Wakeup: 13,
  Brace: 14,
  Grabbed: 15,
  Grabbing: 16,
  Dead: 17,
} as const;
export type PlayerState = (typeof PlayerState)[keyof typeof PlayerState];

export const StunKind = { None: 0, Hit: 1, Block: 2, Counter: 3, Punish: 4 } as const;
export type StunKind = (typeof StunKind)[keyof typeof StunKind];

export const BlockKind = { None: 0, Standing: 1, Crouching: 2, Air: 3 } as const;
export type BlockKind = (typeof BlockKind)[keyof typeof BlockKind];

/** Bitmaska P_INVULN. */
export const InvulnKind = {
  None: 0,
  Strike: 1 << 0,
  Throw: 1 << 1,
  Low: 1 << 2,
  High: 1 << 3,
  Full: (1 << 0) | (1 << 1) | (1 << 2) | (1 << 3),
} as const;

/** Bitmaska P_STATE_FLAGS. */
export const StateFlag = {
  Airborne: 1 << 0,
  Crouching: 1 << 1,
  Cornered: 1 << 2,
  Acclimated: 1 << 3, // ADAPT pełny — 8 s z A = 1.0 (GDD §4.5)
  SurgeInstall: 1 << 4,
  CanCancel: 1 << 5,
  HitConfirmed: 1 << 6,
  FacingLocked: 1 << 7,
} as const;

/** Bitmaska P_SEG_FLAGS[i]. */
export const SegmentFlag = {
  Fractured: 1 << 0,
  Severed: 1 << 1, // odrzucony przez Sever Art — render usuwa kość
  NoRegen: 1 << 2, // KHRYSOL: kryształ się nie leczy (GDD §8.1)
} as const;
