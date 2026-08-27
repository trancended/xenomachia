// Bufor stanu meczu: tworzenie, snapshot, restore, checksum.
// docs/01-ARCHITEKTURA.md §3 · docs/02-DETERMINIZM.md §4.
//
// Cały stan to jeden ArrayBuffer widziany jako Int32Array. Nie ma tu obiektów
// gracza, nie ma klas, nie ma Map — bo rollback robi do 8 resymulacji w jednej
// ramce i każda alokacja to praca GC w środku budżetu 16.6 ms.
//
// Ten plik nie zna reguł gry. Wie tylko, jak stan wygląda i jak go skopiować.

import {
  STATE_WORDS,
  STATE_BYTES,
  HEADER_SIZE,
  H_FRAME,
  H_RNG,
  H_PHASE,
  H_PHASE_TIMER,
  H_ROUND_TIMER,
  H_ROUND_INDEX,
  H_WINS_P0,
  H_WINS_P1,
  H_HITSTOP,
  H_ARENA,
  H_CAM_X,
  H_CAM_Y,
  H_CAM_ZOOM,
  H_FLAGS,
  H_SLOWMO,
  H_HITSPARK_SEQ,
  MAX_PLAYERS,
  MAX_SEGMENTS,
  MAX_PROJECTILES,
  MAX_SWARM,
  ROUND_TIME_FRAMES,
  DIR_HISTORY,
  playerBase,
  projectileBase,
  swarmBase,
  PR_ACTIVE,
  SW_ACTIVE,
  P_POS_X,
  P_POS_Y,
  P_VEL_X,
  P_VEL_Y,
  P_FACING,
  P_STATE,
  P_STATE_FRAME,
  P_STATE_FLAGS,
  P_CHAR,
  P_VIT,
  P_VIT_MAX,
  P_SURGE,
  P_ADAPT,
  P_ADAPT_A,
  P_STUN,
  P_HITSTOP,
  P_STUN_KIND,
  P_COMBO_HITS,
  P_COMBO_DMG,
  P_COMBO_SCALE,
  P_PRORATION,
  P_JUGGLE,
  P_AIR_JUMPS,
  P_AIR_DASHES,
  P_MOVE_ID,
  P_MOVE_FRAME,
  P_HIT_MASK,
  P_ARMOR,
  P_INVULN,
  P_BLOCK_KIND,
  P_PUSH_W,
  P_PUSH_H,
  P_RESOURCE0,
  P_RESOURCE1,
  P_FRACTURES,
  P_ADRENALINE,
  P_SURGE_STACK_MAX,
  P_THROW_TECH,
  P_CHARGE_B,
  P_CHARGE_D,
  P_INPUT_CUR,
  P_INPUT_PREV,
  P_SEVER_USED,
  P_EXCISION_READY,
  P_WALL_DIST,
  P_LAST_HIT_SEG,
  P_DIR_HIST,
  P_SEG_INTEGRITY,
  P_SEG_FLAGS,
  MatchPhase,
  PlayerState,
  StunKind,
  BlockKind,
  InvulnKind,
  SegmentFlag,
  CH_VIT,
  CH_PUSH_W,
  CH_PUSH_H,
  SG_INTEGRITY_MAX,
  SG_FLAGS,
  SG_FRACTURE_FX,
  SG_WALK_PENALTY,
  AR_WIDTH,
  fnv1a,
  type SimState,
  type MatchConfig,
} from '@xeno/proto';

import { ONE, fromInt } from './fixed.ts';
import { seedFor } from './rng.ts';
import {
  charIndexOf,
  charRecord,
  charField,
  segCount,
  segField,
  arenaIndexOf,
  arenaRecord,
  arenaField,
  contentLoaded,
  FALLBACK_VIT,
  FALLBACK_PUSH_W,
  FALLBACK_PUSH_H,
  FALLBACK_ARENA_W,
} from './content.ts';
import { P_ADAPT_FRAC, P_ACCLIM_TIMER, P_SURGE_FRAC, P_INSTALL_TIMER, P_TAP_TIMER, P_TAP_DIR } from './slots.ts';

/** Klatki intra rundy (postacie stoją, timer nie leci). */
export const INTRO_FRAMES = 60;

/** Domyślny rozstaw graczy na starcie rundy (u od środka areny). */
export const START_OFFSET = fromInt(6);

/** Bazowe stacki Surge (GDD §4.3: cap 3, +1 przy dwóch frakturach). */
export const SURGE_STACK_BASE = 3;

// ---------------------------------------------------------------------------
// Widoki na bufory.
//
// `snapshotInto` i `checksum` potrzebują widoku na CUDZY ArrayBuffer (ring
// netcode'u), a widoku nie da się zrobić bez `new`. Trzymamy je w WeakMapie:
// to nie jest stan symulacji (tick tego nie czyta i nie zapisuje), nie da się
// po tym iterować, więc kolejność nie ma jak wpłynąć na wynik — a ring
// rollbacku przestaje alokować po pierwszym okrążeniu.
// ---------------------------------------------------------------------------

const wordViews = new WeakMap<ArrayBuffer, Int32Array>();
const byteViews = new WeakMap<ArrayBuffer, Uint8Array>();

function wordsOf(buf: ArrayBuffer): Int32Array {
  let v = wordViews.get(buf);
  if (v === undefined) {
    v = new Int32Array(buf, 0, STATE_WORDS);
    wordViews.set(buf, v);
  }
  return v;
}

function bytesOf(buf: ArrayBuffer): Uint8Array {
  let v = byteViews.get(buf);
  if (v === undefined) {
    v = new Uint8Array(buf, 0, STATE_BYTES);
    byteViews.set(buf, v);
  }
  return v;
}

// ---------------------------------------------------------------------------
// Tworzenie stanu
// ---------------------------------------------------------------------------

/**
 * Nowy stan meczu. Alokuje — wołane wyłącznie poza gorącą ścieżką.
 *
 * `nullAdapt` zapisujemy we fladze nagłówka, bo musi przetrwać rollback
 * i wejść do checksumu: mecz turniejowy i casualowy nie mogą dać tego samego
 * hasha przy tych samych wejściach.
 */
export const HeaderFlag = {
  NullAdapt: 1 << 0,
} as const;

export function createState(config: MatchConfig): SimState {
  const buffer = new ArrayBuffer(STATE_BYTES);
  const w = new Int32Array(buffer);
  wordViews.set(buffer, w);

  w[H_ARENA] = contentLoaded() ? arenaIndexOf(config.arenaId) : 0;
  w[H_ROUND_INDEX] = 0;
  w[H_WINS_P0] = 0;
  w[H_WINS_P1] = 0;
  w[H_FLAGS] = config.nullAdapt === true ? HeaderFlag.NullAdapt : 0;
  w[H_HITSPARK_SEQ] = 0;

  for (let p = 0; p < MAX_PLAYERS; p++) {
    const b = playerBase(p);
    const charId = p === 0 ? config.chars[0] : config.chars[1];
    w[b + P_CHAR] = charId | 0;
    const co = charOffOf(w, p);
    const vit = contentLoaded() ? charField(co, CH_VIT) : FALLBACK_VIT;
    w[b + P_VIT_MAX] = vit;
    w[b + P_VIT] = vit;
    w[b + P_SURGE] = 0;
    w[b + P_SURGE_STACK_MAX] = SURGE_STACK_BASE;
    // Integrity segmentów żyje przez cały mecz (GDD §4.2), więc jest ustawiane
    // raz tutaj, a nie w resetRound.
    const segs = contentLoaded() ? segCount(co) : 0;
    for (let s = 0; s < MAX_SEGMENTS; s++) {
      const max = s < segs ? segField(co, s, SG_INTEGRITY_MAX) : 0;
      w[b + P_SEG_INTEGRITY + s] = max;
      w[b + P_SEG_FLAGS + s] = s < segs ? segField(co, s, SG_FLAGS) & SegmentFlag.NoRegen : 0;
    }
  }

  resetRound(w, config.seed, 0);
  return { buffer, words: w };
}

/** Offset rekordu postaci gracza `p` w buforze contentu. */
export function charOffOf(w: Int32Array, p: number): number {
  return charRecord(charIndexOf(w[playerBase(p) + P_CHAR] as number));
}

/** Offset rekordu areny tej rundy. */
export function arenaOff(w: Int32Array): number {
  return arenaRecord(w[H_ARENA] as number);
}

/** Szerokość areny w u (Q16.16). */
export function arenaWidth(w: Int32Array): number {
  const v = contentLoaded() ? arenaField(arenaOff(w), AR_WIDTH) : 0;
  return v > 0 ? v : FALLBACK_ARENA_W;
}

/**
 * Ustawia stan na początek rundy. Zachowuje to, co GDD każe zachować między
 * rundami: wygrane, SURGE, Integrity, fraktury, Adrenaline. Zeruje wszystko,
 * co jest własnością pojedynczej rundy.
 */
export function resetRound(w: Int32Array, seed: number, round: number): void {
  w[H_FRAME] = 0;
  w[H_RNG] = seedFor(seed, round);
  w[H_PHASE] = MatchPhase.Intro;
  w[H_PHASE_TIMER] = INTRO_FRAMES;
  w[H_ROUND_TIMER] = ROUND_TIME_FRAMES;
  w[H_ROUND_INDEX] = round;
  w[H_HITSTOP] = 0;
  w[H_CAM_X] = 0;
  w[H_CAM_Y] = 0;
  w[H_CAM_ZOOM] = ONE;
  w[H_SLOWMO] = ONE;

  for (let i = 0; i < MAX_PROJECTILES; i++) w[projectileBase(i) + PR_ACTIVE] = 0;
  for (let i = 0; i < MAX_SWARM; i++) w[swarmBase(i) + SW_ACTIVE] = 0;

  for (let p = 0; p < MAX_PLAYERS; p++) {
    const b = playerBase(p);
    const co = charOffOf(w, p);
    const loaded = contentLoaded();

    w[b + P_POS_X] = p === 0 ? -START_OFFSET : START_OFFSET;
    w[b + P_POS_Y] = 0;
    w[b + P_VEL_X] = 0;
    w[b + P_VEL_Y] = 0;
    w[b + P_FACING] = p === 0 ? 1 : -1;
    w[b + P_STATE] = PlayerState.Idle;
    w[b + P_STATE_FRAME] = 0;
    w[b + P_STATE_FLAGS] = 0;
    w[b + P_VIT] = w[b + P_VIT_MAX] as number;
    w[b + P_ADAPT] = 0;
    w[b + P_ADAPT_A] = ONE;
    w[b + P_STUN] = 0;
    w[b + P_HITSTOP] = 0;
    w[b + P_STUN_KIND] = StunKind.None;
    w[b + P_COMBO_HITS] = 0;
    w[b + P_COMBO_DMG] = 0;
    w[b + P_COMBO_SCALE] = ONE;
    w[b + P_PRORATION] = ONE;
    w[b + P_JUGGLE] = 0;
    w[b + P_AIR_JUMPS] = 0;
    w[b + P_AIR_DASHES] = 0;
    w[b + P_MOVE_ID] = -1;
    w[b + P_MOVE_FRAME] = 0;
    w[b + P_HIT_MASK] = 0;
    w[b + P_ARMOR] = 0;
    w[b + P_INVULN] = InvulnKind.None;
    w[b + P_BLOCK_KIND] = BlockKind.None;
    w[b + P_PUSH_W] = loaded ? charField(co, CH_PUSH_W) : FALLBACK_PUSH_W;
    w[b + P_PUSH_H] = loaded ? charField(co, CH_PUSH_H) : FALLBACK_PUSH_H;
    w[b + P_RESOURCE0] = 0;
    w[b + P_RESOURCE1] = 0;
    w[b + P_THROW_TECH] = 0;
    w[b + P_CHARGE_B] = 0;
    w[b + P_CHARGE_D] = 0;
    w[b + P_INPUT_CUR] = 0;
    w[b + P_INPUT_PREV] = 0;
    w[b + P_SEVER_USED] = 0;
    w[b + P_EXCISION_READY] = 0;
    w[b + P_WALL_DIST] = 0;
    w[b + P_LAST_HIT_SEG] = -1;
    for (let i = 0; i < DIR_HISTORY; i++) w[b + P_DIR_HIST + i] = 5;
    w[b + P_ADAPT_FRAC] = 0;
    w[b + P_ACCLIM_TIMER] = 0;
    w[b + P_SURGE_FRAC] = 0;
    w[b + P_INSTALL_TIMER] = 0;
    w[b + P_TAP_TIMER] = 0;
    w[b + P_TAP_DIR] = 0;

    if (w[b + P_PUSH_W] === 0) w[b + P_PUSH_W] = FALLBACK_PUSH_W;
    if (w[b + P_PUSH_H] === 0) w[b + P_PUSH_H] = FALLBACK_PUSH_H;
  }
}

// ---------------------------------------------------------------------------
// Snapshot / restore / checksum
// ---------------------------------------------------------------------------

/** Kopia stanu. Alokuje — do narzędzi i testów; netcode woła `snapshotInto`. */
export function snapshotState(state: SimState): ArrayBuffer {
  return state.buffer.slice(0);
}

/**
 * Zapis stanu do wcześniej zaalokowanego bufora. Zero alokacji po rozgrzaniu
 * (widok na `out` jest w WeakMapie, patrz wyżej).
 */
export function snapshotIntoState(state: SimState, out: ArrayBuffer): void {
  if (out.byteLength < STATE_BYTES) {
    throw new Error(`snapshotInto: bufor ma ${out.byteLength} B, potrzeba ${STATE_BYTES} B`);
  }
  wordsOf(out).set(state.words);
}

/** Przywrócenie stanu ze snapshotu, in place. */
export function restoreState(state: SimState, snap: ArrayBuffer): void {
  if (snap.byteLength < STATE_BYTES) {
    throw new Error(`restore: snapshot ma ${snap.byteLength} B, potrzeba ${STATE_BYTES} B`);
  }
  state.words.set(wordsOf(snap));
}

/** FNV-1a po całym buforze stanu. docs/02-DETERMINIZM.md §4. */
export function checksumState(state: SimState): number {
  return fnv1a(bytesOf(state.buffer));
}

// ---------------------------------------------------------------------------
// Drobne pomocniki wspólne dla modułów symulacji
// ---------------------------------------------------------------------------

/** Indeks przeciwnika. Przy MAX_PLAYERS = 2 to `1 - p`, ale nazwa jest czytelniejsza. */
export function foe(p: number): number {
  return p === 0 ? 1 : 0;
}

/** Czy segment `seg` gracza jest sfrakturowany (GDD §4.2). */
export function isSegFractured(w: Int32Array, b: number, seg: number): boolean {
  if (seg < 0 || seg >= MAX_SEGMENTS) return false;
  return ((w[b + P_SEG_FLAGS + seg] as number) & SegmentFlag.Fractured) !== 0;
}

/** Czy segment został odrzucony przez Sever Art (GDD §8.2 — `Sever: Molt`). */
export function isSegSevered(w: Int32Array, b: number, seg: number): boolean {
  if (seg < 0 || seg >= MAX_SEGMENTS) return false;
  return ((w[b + P_SEG_FLAGS + seg] as number) & SegmentFlag.Severed) !== 0;
}

/**
 * Czy segment NAKŁADA JESZCZE KARY: sfrakturowany i nieodrzucony.
 *
 * To jest predykat, którego pytają wszystkie miejsca liczące debuffy fraktury
 * (−25% dmg, +2f startupu, utrata Brace, backdash bez invuln, walk speed).
 * `isSegFractured` zostaje osobno, bo pytają o niego rzeczy, dla których
 * odrzucenie segmentu NICZEGO nie cofa: liczba fraktur (Adrenaline jest
 * „permanentnie na mecz" — GDD §4.3), regeneracja Integrity między rundami
 * i warunek EXCISION (odrzucona kończyna jest bardziej rozmontowana, nie mniej).
 *
 * Rozdzielenie tych dwóch pojęć jest cała treścią Sever Artu: GDD §8.2 mówi
 * „odrzuca sfrakturowany segment: usuwa jego debuffy", a NIE „cofa frakturę".
 */
export function isSegImpaired(w: Int32Array, b: number, seg: number): boolean {
  if (seg < 0 || seg >= MAX_SEGMENTS) return false;
  const f = w[b + P_SEG_FLAGS + seg] as number;
  return (f & SegmentFlag.Fractured) !== 0 && (f & SegmentFlag.Severed) === 0;
}

/**
 * Suma bitów `SG_FRACTURE_FX` wszystkich segmentów nakładających kary.
 * Czytane przez FSM (utrata Brace, backdash bez invuln) i przez combat (armor).
 */
export function fractureFxMask(w: Int32Array, b: number, co: number): number {
  let mask = 0;
  const n = segCount(co);
  for (let s = 0; s < n && s < MAX_SEGMENTS; s++) {
    if (isSegImpaired(w, b, s)) mask |= segField(co, s, SG_FRACTURE_FX);
  }
  return mask;
}

/** Łączna kara do walk speed od segmentów nakładających kary (Q16.16, 0 = brak). */
export function walkPenaltyOf(w: Int32Array, b: number, co: number): number {
  let pen = 0;
  const n = segCount(co);
  for (let s = 0; s < n && s < MAX_SEGMENTS; s++) {
    if (isSegImpaired(w, b, s)) pen = (pen + segField(co, s, SG_WALK_PENALTY)) | 0;
  }
  return pen > ONE ? ONE : pen;
}

/** Czy gracz jest w powietrzu (pozycja Y < 0 albo stan Airborne). */
export function isAirborne(w: Int32Array, b: number): boolean {
  return w[b + P_STATE] === PlayerState.Airborne || (w[b + P_POS_Y] as number) < 0;
}

export { STATE_BYTES, STATE_WORDS, HEADER_SIZE };
export type { SimState, MatchConfig };
