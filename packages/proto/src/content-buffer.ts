// KONTRAKT — układ SKOMPILOWANEGO bufora contentu.
//
// Ten plik istnieje po to, żeby wątek `content` (który bufor pisze) i wątek `sim`
// (który go czyta) nie rozjechały się. `sim` NIE importuje `content` — czyta bufor
// przez funkcje z tego pliku. docs/04-CONTENT.md.
//
// Wszystkie wartości ułamkowe są zapisane w Q16.16 (oznaczone /*Q*/), wszystkie
// offsety są w SŁOWACH 32-bitowych liczonych od początku bufora.
//
// Kolejność pól jest kontraktem. Nowe pola WYŁĄCZNIE na końcu rekordu + bump
// C_VERSION w content-schema.ts.

import { CONTENT_HEADER_SIZE } from './content-schema.ts';

// ---------------------------------------------------------------------------
// Rekord postaci
// ---------------------------------------------------------------------------

export const CH_ID = 0;
export const CH_VIT = 1;
export const CH_WALK = 2; /*Q*/
export const CH_DASH = 3; /*Q*/
export const CH_DEFENSE = 4; /*Q*/
export const CH_JUMP_VEL = 5; /*Q*/
export const CH_AIR_OPTIONS = 6; // bitmaska AirOptionBit
export const CH_NATIVE_G = 7; /*Q*/
export const CH_NATIVE_RHO = 8; /*Q*/
export const CH_NATIVE_LAMBDA = 9; /*Q*/
export const CH_NATIVE_T = 10; /*Q*/
export const CH_TOL_G = 11; /*Q*/
export const CH_TOL_RHO = 12; /*Q*/
export const CH_TOL_LAMBDA = 13; /*Q*/
export const CH_TOL_T = 14; /*Q*/
export const CH_SEG_COUNT = 15;
export const CH_MOVE_COUNT = 16;
export const CH_BONE_COUNT = 17;
export const CH_SEG_OFF = 18; // offset bezwzględny (w słowach)
export const CH_MOVE_TABLE_OFF = 19; // tablica offsetów ruchów
export const CH_BONE_OFF = 20;
export const CH_ENV_SENSITIVE = 21; // bitmaska EnvStatBit
export const CH_MATERIAL = 22; // MaterialId — czyta tylko render
export const CH_PUSH_W = 23; /*Q*/
export const CH_PUSH_H = 24; /*Q*/

/**
 * Domyślny zestaw hurtboxów postaci — ten, który obowiązuje, gdy ruch nie ma
 * nadpisań. Każdy wpis ma jawny `HX_SEGMENT` (rekord jak w `hurtboxOverrides`,
 * `HURTBOX_RECORD_SIZE`).
 *
 * Dopisane 2026-08-24 na zgłoszenie wątku sim. `docs/04-CONTENT.md` §3 wymagało
 * segmentu tylko dla NADPISAŃ hurtboxa, a nie było zestawu domyślnego — więc
 * `combat.ts` musiał zgadywać, do którego segmentu należy trafienie w postać
 * stojącą bezczynnie. Zgadywał **po skutkach ubocznych fraktury**: „segment
 * z karą do chodzenia to Nogi", „segment odbierający Brace to Głowa". Działa,
 * dopóki żaden inny segment nie dostanie tej samej kary — potem po cichu wskazuje
 * zły segment, a system Rend (filar P2, GDD §4.2) zaczyna uszkadzać nie tę część
 * ciała, w którą trafiono. Podmiana jednej heurystyki na drugą niczego by nie
 * rozstrzygnęła; rozstrzyga dopiero jawna definicja w danych.
 */
export const CH_HURTBOX_OFF = 25;
export const CH_HURTBOX_COUNT = 26;

export const CHAR_RECORD_SIZE = 28; // 27 rezerwa

export const AirOptionBit = {
  DoubleJump: 1 << 0,
  AirDash: 1 << 1,
  Glide: 1 << 2,
  Hover: 1 << 3,
} as const;

/** Które statystyki podlegają współczynnikowi A (GDD §5.2 — jawna lista). */
export const EnvStatBit = {
  WalkSpeed: 1 << 0,
  DashSpeed: 1 << 1,
  JumpVel: 1 << 2,
  AirAccel: 1 << 3,
  ArmorHits: 1 << 4,
  Range: 1 << 5,
  InvulnFrames: 1 << 6,
  AirDamage: 1 << 7,
  GlideDuration: 1 << 8,
} as const;

export const MaterialId = {
  Chitin: 0,
  Crystal: 1,
  Gas: 2,
  Swarm: 3,
  Mycelium: 4,
  Parasite: 5,
} as const;

// ---------------------------------------------------------------------------
// Rekord segmentu morfologii (GDD §4.2)
// ---------------------------------------------------------------------------

export const SG_INTEGRITY_MAX = 0;
export const SG_FLAGS = 1; // np. NoRegen dla kryształu
export const SG_FRACTURE_FX = 2; // bitmaska FractureFxBit
export const SG_WALK_PENALTY = 3; /*Q*/ // 0 = brak
export const SEGMENT_RECORD_SIZE = 4;

export const FractureFxBit = {
  LoseArmor: 1 << 0,
  LoseBrace: 1 << 1,
  LoseLauncher: 1 << 2,
  LoseWallsplat: 1 << 3,
  BackdashNoInvuln: 1 << 4,
} as const;

// ---------------------------------------------------------------------------
// Rekord kości (rig proceduralny — czyta render, sim ignoruje)
// ---------------------------------------------------------------------------

export const BN_PARENT = 0; // indeks kości rodzica, -1 dla roota
export const BN_LEN = 1; /*Q*/
export const BN_W0 = 2; /*Q*/
export const BN_W1 = 3; /*Q*/
export const BN_SEGMENT = 4; // indeks segmentu morfologii, -1 = brak
export const BONE_RECORD_SIZE = 6; // 5 rezerwa

// ---------------------------------------------------------------------------
// Rekord ruchu
// ---------------------------------------------------------------------------

export const MV_STARTUP = 0;
export const MV_ACTIVE = 1;
export const MV_RECOVERY = 2;
export const MV_ON_BLOCK = 3;
export const MV_ON_HIT = 4;
export const MV_DAMAGE = 5;
export const MV_REND = 6;
export const MV_PRORATION = 7; /*Q*/
export const MV_ATTRIBUTES = 8; // bitmaska MoveAttrBit
export const MV_PROPERTIES = 9; // bitmaska MovePropBit
export const MV_SOURCE_SEG = 10; // indeks segmentu; fraktura psuje ten ruch
export const MV_SURGE_COST = 11;
export const MV_HITBOX_COUNT = 12;
export const MV_HURT_GROUP_COUNT = 13;
export const MV_CANCEL_ON_HIT = 14; // bitmaska CancelBit
export const MV_CANCEL_ON_BLOCK = 15;
export const MV_MOTION = 16; // MotionId
export const MV_BUTTONS = 17; // bitmaska przycisków z input.ts
export const MV_STANCE = 18; // StanceId
export const MV_REQ_FRACTURE = 19; // Sever Art
export const MV_HITBOX_OFF = 20; // offset bezwzględny
export const MV_HURT_OFF = 21;
export const MV_POSE_TRACK = 22; // indeks ścieżki pozy (render)
/**
 * Kierunek wymagany do wywołania ruchu, w notacji numpad **względem facing**
 * (5 = neutral/dowolny, 6 = przód, 4 = tył, 2 = dół, 3 = dół-przód, 8 = góra…).
 *
 * Dopisane 2026-08-13 na zgłoszenie wątku sim: `MotionId` opisuje wyłącznie
 * sekwencje (236, 623…), a normale kierunkowe — 6H „Impale" TZAR-EKHA, 2H, 4M —
 * to osobna oś. Wyprowadzanie kierunku z bitów w `MV_BUTTONS` było niejawne
 * i myliło „przycisk" z „kierunkiem".
 */
export const MV_DIRECTION = 23;

/**
 * Okno klatek nietykalności ruchu i jej rodzaj (bitmaska `InvulnKind` z layout.ts).
 *
 * Dopisane 2026-08-13 na zgłoszenie wątku content: `MovePropBit.Invuln` mówiło
 * TYLKO „ten ruch ma jakąś nietykalność", a GDD §8.2 opisuje ją oknami —
 * Chitin Snap `i1–7 invuln`, Silent Step `i8–14 invuln`, Blade Guard `i3–14 parry`.
 * Bez okien nie da się tych ruchów wyrazić w danych, a to są trzy z piętnastu
 * ruchów jedynej w pełni zaprojektowanej postaci.
 *
 * Klatki liczone od startu ruchu, 1-indeksowane jak w notacji FGC (`i1` = pierwsza).
 * `MV_INVULN_START = 0` oznacza brak nietykalności.
 */
export const MV_INVULN_START = 24;
export const MV_INVULN_END = 25;
export const MV_INVULN_KIND = 26;

/** Armor: ile trafień pochłania i w jakim oknie klatek. 0 = brak. */
export const MV_ARMOR_HITS = 27;
export const MV_ARMOR_START = 28;
export const MV_ARMOR_END = 29;

/**
 * Które własności TEGO ruchu skalują się współczynnikiem A (bitmaska `MoveEnvBit`).
 *
 * Dopisane 2026-08-13 na zgłoszenie wątku content: `CH_ENV_SENSITIVE` jest maską
 * per postać, a GDD §5.2 wymienia pozycje per ruch — „`5H range`", „`Chitin Snap
 * invuln frames`". Sprowadzenie tego do maski globalnej znaczyłoby, że adaptacja
 * dotyka albo wszystkich ruchów, albo żadnego — czyli dokładnie ten płaski mnożnik,
 * przed którym GDD ostrzega („inaczej to jest płaski mnożnik i nudy").
 *
 * `CH_ENV_SENSITIVE` zostaje dla statystyk globalnych (walk, dash, skok, armor).
 */
export const MV_ENV_SENSITIVE = 30;

export const MOVE_RECORD_SIZE = 34; // 31–33 rezerwa

/** Bitmaska `MV_ENV_SENSITIVE`. */
export const MoveEnvBit = {
  Range: 1 << 0,
  Damage: 1 << 1,
  InvulnFrames: 1 << 2,
  Startup: 1 << 3,
  Advance: 1 << 4,
  Knockback: 1 << 5,
} as const;

export const MoveAttrBit = {
  High: 1 << 0,
  Low: 1 << 1,
  Overhead: 1 << 2,
  Unblockable: 1 << 3,
  PierceBrace: 1 << 4,
  Projectile: 1 << 5,
  CommandGrab: 1 << 6,
} as const;

export const MovePropBit = {
  Launcher: 1 << 0,
  WallsplatOnCounter: 1 << 1,
  Armor: 1 << 2,
  Invuln: 1 << 3,
  Advance: 1 << 4,
  Install: 1 << 5,
} as const;

export const CancelBit = {
  Normal: 1 << 0,
  Special: 1 << 1,
  Surge: 1 << 2,
  Dash: 1 << 3,
  Jump: 1 << 4,
} as const;

/** Motion inputy z GDD §3. Kolejność jest kontraktem. */
export const MotionId = {
  None: 0,
  QcF: 1, // 236
  QcB: 2, // 214
  Dp: 3, // 623
  HcF: 4, // 41236
  HcB: 5, // 63214
  DoubleQcF: 6, // 236236 — Surge
  DoubleQcB: 7, // 214214 — Sever
  ChargeB: 8, // [4]6
  ChargeD: 9, // [2]8
} as const;

export const StanceId = { Ground: 0, Air: 1, Crouch: 2, Any: 3 } as const;

// ---------------------------------------------------------------------------
// Rekord hitboxa
// ---------------------------------------------------------------------------

export const HB_FRAME_START = 0;
export const HB_FRAME_END = 1;
export const HB_X = 2; /*Q*/
export const HB_Y = 3; /*Q*/
export const HB_W = 4; /*Q*/
export const HB_H = 5; /*Q*/
export const HB_HITSTUN = 6;
export const HB_BLOCKSTUN = 7;
export const HB_KB_X = 8; /*Q*/
export const HB_KB_Y = 9; /*Q*/
export const HB_HITSTOP = 10;
export const HB_REND = 11;
export const HITBOX_RECORD_SIZE = 12;

/** Grupa nadpisań hurtboxa: nagłówek + count × rekord. */
export const HG_FRAME_START = 0;
export const HG_FRAME_END = 1;
export const HG_COUNT = 2;
export const HURT_GROUP_HEADER = 4; // 3 rezerwa

export const HX_X = 0; /*Q*/
export const HX_Y = 1; /*Q*/
export const HX_W = 2; /*Q*/
export const HX_H = 3; /*Q*/
export const HX_SEGMENT = 4; // KAŻDY hurtbox ma segment — bez tego Rend nie działa
export const HURTBOX_RECORD_SIZE = 6; // 5 rezerwa

// ---------------------------------------------------------------------------
// Rekord areny
// ---------------------------------------------------------------------------

export const AR_ID = 0;
export const AR_ENV_G = 1; /*Q*/
export const AR_ENV_RHO = 2; /*Q*/
export const AR_ENV_LAMBDA = 3; /*Q*/
export const AR_ENV_T = 4; /*Q*/
export const AR_FORCE_ADAPT_ONE = 5;
export const AR_WIDTH = 6; /*Q*/
export const AR_CEILING = 7; /*Q*/
export const AR_WALLS = 8; // 0 hard | 1 ringout | 2 mixed
export const AR_HAZARD_COUNT = 9;
export const AR_HAZARD_OFF = 10;
export const AR_VISUAL_SEED = 11; // czyta tylko render
export const AR_VISUAL_LAYERS = 12;
export const AR_VISUAL_PALETTE = 13;
export const ARENA_RECORD_SIZE = 16;

export const HZ_KIND = 0;
export const HZ_X = 1; /*Q*/
export const HZ_W = 2; /*Q*/
export const HZ_PERIOD = 3;
export const HZ_DAMAGE = 4;
export const HAZARD_RECORD_SIZE = 6;

// ---------------------------------------------------------------------------
// Odczyt — jedyny dozwolony sposób dostania się do bufora contentu.
// Funkcje czyste, bez alokacji, bezpieczne do wołania w gorącej ścieżce.
// ---------------------------------------------------------------------------

export function charTableOffset(c: Int32Array): number {
  return c[CONTENT_HEADER_SIZE - 2] ?? CONTENT_HEADER_SIZE;
}

/** Offset (w słowach) rekordu postaci o indeksie `i` w tablicy postaci. */
export function charOffset(c: Int32Array, i: number): number {
  return c[charTableOffset(c) + i] ?? 0;
}

/** Znajduje indeks postaci po `charId` z contentu. Liniowo — wołane raz na mecz. */
export function findCharIndex(c: Int32Array, charId: number): number {
  const count = c[4] ?? 0;
  for (let i = 0; i < count; i++) {
    if (c[charOffset(c, i) + CH_ID] === charId) return i;
  }
  return -1;
}

export function segmentOffset(c: Int32Array, charOff: number, seg: number): number {
  return (c[charOff + CH_SEG_OFF] ?? 0) + seg * SEGMENT_RECORD_SIZE;
}

export function boneOffset(c: Int32Array, charOff: number, bone: number): number {
  return (c[charOff + CH_BONE_OFF] ?? 0) + bone * BONE_RECORD_SIZE;
}

export function moveOffset(c: Int32Array, charOff: number, move: number): number {
  return c[(c[charOff + CH_MOVE_TABLE_OFF] ?? 0) + move] ?? 0;
}

export function hitboxOffset(c: Int32Array, moveOff: number, hb: number): number {
  return (c[moveOff + MV_HITBOX_OFF] ?? 0) + hb * HITBOX_RECORD_SIZE;
}

// ---------------------------------------------------------------------------
// Dopisane 2026-08-24 na zgłoszenie wątku content. Brakujące pary helperów
// sprawiły, że TRZY wątki liczyły ten sam offset z palca — a arytmetyka
// adresowania bufora to dokładnie ten rodzaj kodu, w którym pomyłka nie daje
// błędu, tylko odczyt sąsiedniego pola.
// ---------------------------------------------------------------------------

/** Offset `i`-tego DOMYŚLNEGO hurtboxa postaci (rekord jak w nadpisaniach). */
export function charHurtboxOffset(c: Int32Array, charOff: number, i: number): number {
  return (c[charOff + CH_HURTBOX_OFF] ?? 0) + i * HURTBOX_RECORD_SIZE;
}

/** Ile domyślnych hurtboxów ma postać. */
export function charHurtboxCount(c: Int32Array, charOff: number): number {
  return c[charOff + CH_HURTBOX_COUNT] ?? 0;
}

export function arenaTableOffset(c: Int32Array): number {
  return c[CONTENT_HEADER_SIZE - 1] ?? CONTENT_HEADER_SIZE;
}

/** Offset rekordu areny o indeksie `i` w tablicy aren. */
export function arenaOffset(c: Int32Array, i: number): number {
  return c[arenaTableOffset(c) + i] ?? 0;
}

/**
 * Indeks areny po jej `arenaId`. Liniowo — wołane raz na mecz.
 *
 * Uwaga: **indeks to nie to samo co id** (Null Chamber ma id 7 przy indeksie 2).
 * Ta sama pułapka, która kazała nazwać `H_ARENA_INDEX` — patrz `layout.ts`.
 */
export function findArenaIndex(c: Int32Array, arenaId: number): number {
  const count = c[5] ?? 0;
  for (let i = 0; i < count; i++) {
    if (c[arenaOffset(c, i) + AR_ID] === arenaId) return i;
  }
  return -1;
}

/** Offset `i`-tego hazardu areny. */
export function hazardOffset(c: Int32Array, arenaOff: number, i: number): number {
  return (c[arenaOff + AR_HAZARD_OFF] ?? 0) + i * HAZARD_RECORD_SIZE;
}
