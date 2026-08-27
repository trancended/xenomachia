// Maszyna stanów postaci: ruch, skok, dash, backdash, atak, blok, Brace.
// GDD §3.1 (klatki ruchu), §3.2 (konwencje frame data), §3.3 (obrona).
//
// Zasada porządkująca: FSM decyduje CO postać robi i ustawia prędkości; fizyka
// decyduje GDZIE ląduje; combat decyduje, co z tego trafiło. Żaden z tych trzech
// modułów nie zagląda w decyzje pozostałych w tej samej klatce — inaczej
// kolejność aktualizacji graczy zaczyna wpływać na wynik, a to jest desync.
//
// Numeracja klatek ruchu jest 1-BASED i zgodna z tabelą GDD §3.2: „startup 5"
// znaczy, że pierwsza aktywna klatka to klatka 5. Stąd total ruchu z hitboxem
// to startup + active + recovery − 1, a nie suma trzech liczb.

import {
  P_POS_Y,
  P_VEL_X,
  P_VEL_Y,
  P_FACING,
  P_STATE,
  P_STATE_FRAME,
  P_STATE_FLAGS,
  P_SURGE,
  P_STUN,
  P_STUN_KIND,
  P_AIR_JUMPS,
  P_AIR_DASHES,
  P_MOVE_ID,
  P_MOVE_FRAME,
  P_HIT_MASK,
  P_ARMOR,
  P_INVULN,
  P_BLOCK_KIND,
  P_FRACTURES,
  P_SEVER_USED,
  P_INPUT_CUR,
  P_INPUT_PREV,
  P_POS_X,
  MAX_PLAYERS,
  playerBase,
  PlayerState,
  StateFlag,
  StunKind,
  BlockKind,
  InvulnKind,
  MotionId,
  StanceId,
  CancelBit,
  MoveAttrBit,
  MovePropBit,
  FractureFxBit,
  AirOptionBit,
  InputBit,
  CH_WALK,
  CH_DASH,
  CH_JUMP_VEL,
  CH_AIR_OPTIONS,
  MV_STARTUP,
  MV_ACTIVE,
  MV_RECOVERY,
  MV_ATTRIBUTES,
  MV_PROPERTIES,
  MV_SOURCE_SEG,
  MV_SURGE_COST,
  MV_CANCEL_ON_HIT,
  MV_CANCEL_ON_BLOCK,
  MV_MOTION,
  MV_BUTTONS,
  MV_STANCE,
  MV_DIRECTION,
  MV_REQ_FRACTURE,
  resolveSocd,
  expandMacros,
} from '@xeno/proto';

import { ONE, mulQ, absQ } from './fixed.ts';
import {
  moveCount,
  moveRecord,
  moveField,
  charField,
  perFrame,
  contentLoaded,
  FALLBACK_WALK,
  FALLBACK_DASH,
  FALLBACK_JUMP,
} from './content.ts';
import {
  charOffOf,
  foe,
  isSegImpaired,
  fractureFxMask,
  walkPenaltyOf,
} from './state.ts';
import { severTarget, severSegment } from './morphology.ts';
import { P_ACCLIM_TIMER, P_TAP_TIMER, P_TAP_DIR } from './slots.ts';
import {
  dirOf,
  dirAt,
  pushDir,
  updateCharge,
  matchMotion,
  dirMatches,
  isBack,
  isDown,
  isUp,
  isForward,
} from './motion.ts';

// ---------------------------------------------------------------------------
// Stałe klatkowe — GDD §3.1
// ---------------------------------------------------------------------------

export const PREJUMP_FRAMES = 4;
export const LANDING_FRAMES = 3;
export const DASH_FRAMES = 16;
/** Dash jest cancelowalny od i8, czyli od klatki o indeksie 7. */
export const DASH_CANCEL_FROM = 7;
export const BACKDASH_FRAMES = 22;
/** Backdash ma invuln i1–7 → indeksy klatek 0..6. */
export const BACKDASH_INVULN = 7;
export const BRACE_TOTAL = 12;
export const BRACE_STARTUP = 3;
export const BRACE_WHIFF_RECOVERY = 18;
export const KNOCKDOWN_FRAMES = 30;
export const WAKEUP_FRAMES = 12;

/** Okno na drugie tapnięcie kierunku (dash z podwójnego tapnięcia). */
export const TAP_WINDOW = 10;

/** Fraktura dokłada +2f do startupu ruchu z tego segmentu (GDD §4.2). */
export const FRACTURE_STARTUP_PENALTY = 2;

/** Bity `P_HIT_MASK`: 0–1 „trafiłem gracza p", 8–9 „gracz p to zablokował". */
export const HIT_MASK_BLOCK_SHIFT = 8;

/** Mnożnik prędkości poziomej nadawanej skokowi z kierunkiem. */
const JUMP_DRIFT = 78643; // 1.2

/** Impuls ruchu z własnością Advance — brak pola w kontrakcie, patrz raport. */
const ADVANCE_FACTOR = 32768; // 0.5 × dash

// ---------------------------------------------------------------------------
// Wejście
// ---------------------------------------------------------------------------

/**
 * Normalizacja wejścia: SOCD → makra → synteza bitów makr ze składowych.
 *
 * Klawiatura wysyła L+M jako dwa bity, pad z makrem wysyła bit Grab. Kontrakt
 * każe zachować tę różnicę NA DRUCIE, ale mechanicznie obie drogi muszą dać ten
 * sam efekt — więc uzgadniamy je tutaj, w symulacji, raz.
 */
export function normalizeInput(raw: number): number {
  let v = expandMacros(resolveSocd(raw));
  if ((v & (InputBit.L | InputBit.M)) === (InputBit.L | InputBit.M)) v |= InputBit.Grab;
  if ((v & (InputBit.M | InputBit.H)) === (InputBit.M | InputBit.H)) v |= InputBit.Brace;
  return v & 0xffff;
}

/** Zapisuje wejście klatki do bufora stanu i przesuwa poprzednie. */
export function writeInput(w: Int32Array, b: number, raw: number): void {
  w[b + P_INPUT_PREV] = w[b + P_INPUT_CUR] as number;
  w[b + P_INPUT_CUR] = normalizeInput(raw);
}

/**
 * Facing obu graczy naraz, z pozycji SPRZED aktualizacji.
 *
 * Gdyby facing gracza 0 był liczony po ruchu gracza 0, a gracza 1 przed, wynik
 * zależałby od kolejności pętli — czyli dokładnie ta klasa błędu, przed którą
 * ostrzega docs/02-DETERMINIZM.md §6 punkt 2.
 */
export function updateFacing(w: Int32Array): void {
  const b0 = playerBase(0);
  const b1 = playerBase(1);
  const x0 = w[b0 + P_POS_X] as number;
  const x1 = w[b1 + P_POS_X] as number;
  if (x0 === x1) return;
  const f0 = x1 > x0 ? 1 : -1;
  if (canTurn(w, b0)) w[b0 + P_FACING] = f0;
  if (canTurn(w, b1)) w[b1 + P_FACING] = -f0;
}

function canTurn(w: Int32Array, b: number): boolean {
  if (((w[b + P_STATE_FLAGS] as number) & StateFlag.FacingLocked) !== 0) return false;
  const st = w[b + P_STATE] as number;
  return (
    st === PlayerState.Idle ||
    st === PlayerState.WalkFwd ||
    st === PlayerState.WalkBack ||
    st === PlayerState.Crouch ||
    st === PlayerState.Landing ||
    st === PlayerState.Wakeup
  );
}

// ---------------------------------------------------------------------------
// Statystyki wyliczane z contentu
// ---------------------------------------------------------------------------

/** Prędkość chodzenia na klatkę, po karach za fraktury i bonusie Acclimation. */
export function walkSpeed(w: Int32Array, b: number, co: number, a: number): number {
  const base = contentLoaded() ? charField(co, CH_WALK) : FALLBACK_WALK;
  let v = perFrame(mulQ(base > 0 ? base : FALLBACK_WALK, a));
  const pen = walkPenaltyOf(w, b, co);
  if (pen > 0) v = mulQ(v, (ONE - pen) | 0);
  if ((w[b + P_ACCLIM_TIMER] as number) > 0) v = mulQ(v, 72089); // +10% (GDD §4.5)
  return v;
}

export function dashSpeed(w: Int32Array, co: number, a: number): number {
  const base = contentLoaded() ? charField(co, CH_DASH) : FALLBACK_DASH;
  return perFrame(mulQ(base > 0 ? base : FALLBACK_DASH, a));
}

export function jumpVelocity(co: number, a: number): number {
  const base = contentLoaded() ? charField(co, CH_JUMP_VEL) : FALLBACK_JUMP;
  return perFrame(mulQ(base > 0 ? base : FALLBACK_JUMP, a));
}

// ---------------------------------------------------------------------------
// Ruchy z contentu
// ---------------------------------------------------------------------------

/**
 * Startup ruchu z uwzględnieniem fraktury segmentu źródłowego (GDD §4.2).
 * Segment odrzucony przez Sever Art kary już nie nakłada — stąd `isSegImpaired`,
 * a nie `isSegFractured` (GDD §8.2).
 */
export function moveStartup(w: Int32Array, b: number, mo: number): number {
  const base = moveField(mo, MV_STARTUP);
  return isSegImpaired(w, b, moveField(mo, MV_SOURCE_SEG))
    ? base + FRACTURE_STARTUP_PENALTY
    : base;
}

/** Łączna długość ruchu w klatkach. */
export function moveTotal(w: Int32Array, b: number, mo: number): number {
  const startup = moveStartup(w, b, mo);
  const active = moveField(mo, MV_ACTIVE);
  const recovery = moveField(mo, MV_RECOVERY);
  return active > 0 ? startup + active + recovery - 1 : startup + recovery;
}

/** Przesunięcie klatek hitboxów wynikające z fraktury (0 albo +2). */
export function moveHitboxShift(w: Int32Array, b: number, mo: number): number {
  return isSegImpaired(w, b, moveField(mo, MV_SOURCE_SEG)) ? FRACTURE_STARTUP_PENALTY : 0;
}

/** Klasa ruchu do maski cancelów. */
function moveClass(mo: number): number {
  if (moveField(mo, MV_SURGE_COST) > 0) return CancelBit.Surge;
  if (moveField(mo, MV_MOTION) !== MotionId.None) return CancelBit.Special;
  return CancelBit.Normal;
}

/** Priorytet wyszukiwania: super > special > normal kierunkowy > normal. */
function movePriority(mo: number): number {
  const motion = moveField(mo, MV_MOTION);
  if (motion === MotionId.DoubleQcF || motion === MotionId.DoubleQcB) return 3;
  if (motion !== MotionId.None) return 2;
  return moveField(mo, MV_DIRECTION) !== 5 ? 1 : 0;
}

function stanceOk(stance: number, airborne: boolean, crouching: boolean): boolean {
  if (stance === StanceId.Any) return true;
  if (airborne) return stance === StanceId.Air;
  if (stance === StanceId.Air) return false;
  return stance === StanceId.Crouch ? crouching : !crouching;
}

/**
 * Szuka ruchu pasującego do wejścia. Iteracja jest po INDEKSACH tablicy ruchów
 * z bufora contentu — kolejność jest częścią determinizmu (docs/02 §3).
 * Zwraca indeks ruchu albo −1.
 */
export function findMove(
  w: Int32Array,
  b: number,
  co: number,
  dir: number,
  cur: number,
  pressed: number,
  airborne: boolean,
  crouching: boolean,
  cancelMask: number,
): number {
  if (!contentLoaded() || pressed === 0) return -1;
  const n = moveCount(co);
  const surge = w[b + P_SURGE] as number;
  const fractures = w[b + P_FRACTURES] as number;

  for (let prio = 3; prio >= 0; prio--) {
    for (let i = 0; i < n; i++) {
      const mo = moveRecord(co, i);
      if (movePriority(mo) !== prio) continue;

      const buttons = moveField(mo, MV_BUTTONS);
      if (buttons === 0) continue;
      if ((buttons & cur) !== buttons) continue;
      if ((buttons & pressed) === 0) continue;
      if (!stanceOk(moveField(mo, MV_STANCE), airborne, crouching)) continue;
      if (!dirMatches(moveField(mo, MV_DIRECTION), dir)) continue;
      if (!matchMotion(w, b, moveField(mo, MV_MOTION))) continue;

      const cost = moveField(mo, MV_SURGE_COST);
      if (cost > surge) continue;
      // Sever Art (GDD §4.3): ≥`req` własnych fraktur, raz na rundę i MUSI być
      // co odrzucić — inaczej ruch spalałby jedyne użycie na nic.
      const req = moveField(mo, MV_REQ_FRACTURE);
      if (req > 0) {
        if (fractures < req) continue;
        if ((w[b + P_SEVER_USED] as number) !== 0) continue;
        if (severTarget(w, b, co) < 0) continue;
      }
      if (cancelMask !== -1 && (cancelMask & moveClass(mo)) === 0) continue;

      return i;
    }
  }
  return -1;
}

/** Rozpoczyna ruch. `cancelMask === -1` znaczy „z wolnego stanu, bez cancelu". */
export function startMove(w: Int32Array, b: number, co: number, idx: number): void {
  const mo = moveRecord(co, idx);
  w[b + P_STATE] = PlayerState.Attack;
  w[b + P_STATE_FRAME] = 0;
  w[b + P_MOVE_ID] = idx;
  w[b + P_MOVE_FRAME] = 1;
  w[b + P_HIT_MASK] = 0;
  w[b + P_STATE_FLAGS] = (w[b + P_STATE_FLAGS] as number) & ~StateFlag.HitConfirmed;
  w[b + P_SURGE] = ((w[b + P_SURGE] as number) - moveField(mo, MV_SURGE_COST)) | 0;
  if (moveField(mo, MV_REQ_FRACTURE) > 0) w[b + P_SEVER_USED] = 1;

  const props = moveField(mo, MV_PROPERTIES);
  const fx = fractureFxMask(w, b, co);
  // Fraktura segmentu źródłowego odbiera ruchowi jedną własność (GDD §4.2).
  const armorLost = (fx & FractureFxBit.LoseArmor) !== 0;
  w[b + P_ARMOR] = (props & MovePropBit.Armor) !== 0 && !armorLost ? 1 : 0;

  if ((props & MovePropBit.Advance) !== 0) {
    const facing = (w[b + P_FACING] as number) < 0 ? -1 : 1;
    w[b + P_VEL_X] = facing * mulQ(dashSpeed(w, co, ONE), ADVANCE_FACTOR);
  }
}

// ---------------------------------------------------------------------------
// Pomocnicze przejścia
// ---------------------------------------------------------------------------

export function setState(w: Int32Array, b: number, st: number): void {
  w[b + P_STATE] = st;
  w[b + P_STATE_FRAME] = 0;
  let flags = w[b + P_STATE_FLAGS] as number;
  flags = st === PlayerState.Crouch ? flags | StateFlag.Crouching : flags & ~StateFlag.Crouching;
  if (st !== PlayerState.Attack) flags &= ~StateFlag.HitConfirmed;
  w[b + P_STATE_FLAGS] = flags;
  if (st !== PlayerState.Attack) {
    w[b + P_MOVE_ID] = -1;
    w[b + P_MOVE_FRAME] = 0;
  }
}

function setAirborne(w: Int32Array, b: number, on: boolean): void {
  const flags = w[b + P_STATE_FLAGS] as number;
  w[b + P_STATE_FLAGS] = on ? flags | StateFlag.Airborne : flags & ~StateFlag.Airborne;
}

/** Stan „wolny" — można z niego zacząć dowolną akcję naziemną. */
function isFree(st: number): boolean {
  return (
    st === PlayerState.Idle ||
    st === PlayerState.WalkFwd ||
    st === PlayerState.WalkBack ||
    st === PlayerState.Crouch ||
    st === PlayerState.Wakeup
  );
}

/** Blok: trzymanie tyłu w stanie, w którym postać w ogóle może się bronić. */
function updateBlockKind(w: Int32Array, b: number, dir: number, airborne: boolean): void {
  const st = w[b + P_STATE] as number;
  const guarding = isFree(st) || st === PlayerState.Blockstun;
  if (airborne || !guarding || !isBack(dir)) {
    w[b + P_BLOCK_KIND] = BlockKind.None;
    return;
  }
  w[b + P_BLOCK_KIND] = isDown(dir) ? BlockKind.Crouching : BlockKind.Standing;
}

// ---------------------------------------------------------------------------
// Główny krok FSM jednego gracza
// ---------------------------------------------------------------------------

/**
 * Lądowanie. Wołane PO kroku fizyki, bo dopiero ona wie, że postać przeszła
 * przez y = 0. FSM ustawia prędkości, fizyka je całkuje — kolejność odwrotna
 * dawałaby klatkę opóźnienia na każdym skoku.
 */
export function applyLanding(w: Int32Array, p: number): void {
  const b = playerBase(p);
  const facing = (w[b + P_FACING] as number) < 0 ? -1 : 1;
  const dir = dirOf(w[b + P_INPUT_CUR] as number, facing);
  const st = w[b + P_STATE] as number;

  setAirborne(w, b, false);
  w[b + P_VEL_X] = 0;
  w[b + P_AIR_JUMPS] = 0;
  w[b + P_AIR_DASHES] = 0;

  if (st === PlayerState.Hitstun) {
    setState(w, b, PlayerState.Knockdown);
    w[b + P_STUN] = 0;
    w[b + P_STUN_KIND] = StunKind.None;
    w[b + P_INVULN] = InvulnKind.Full;
  } else {
    setState(w, b, PlayerState.Landing);
  }
  updateBlockKind(w, b, dir, false);
}

/** @param a współczynnik adaptacji A (Q16.16) — GDD §5.2 */
export function fsmTick(w: Int32Array, p: number, a: number): void {
  const b = playerBase(p);
  const co = charOffOf(w, p);
  const facing = (w[b + P_FACING] as number) < 0 ? -1 : 1;
  const cur = w[b + P_INPUT_CUR] as number;
  const prev = w[b + P_INPUT_PREV] as number;
  const pressed = cur & ~prev;
  const dir = dirOf(cur, facing);

  pushDir(w, b, dir);
  updateCharge(w, b, dir);

  const st = w[b + P_STATE] as number;
  const airborne = ((w[b + P_STATE_FLAGS] as number) & StateFlag.Airborne) !== 0;

  // Ogłuszenie ma pierwszeństwo przed wszystkim poza lądowaniem.
  if (st === PlayerState.Hitstun || st === PlayerState.Blockstun) {
    const stun = ((w[b + P_STUN] as number) - 1) | 0;
    w[b + P_STUN] = stun > 0 ? stun : 0;
    w[b + P_STATE_FRAME] = ((w[b + P_STATE_FRAME] as number) + 1) | 0;
    if (stun <= 0) {
      w[b + P_STUN_KIND] = StunKind.None;
      setState(w, b, airborne ? PlayerState.Airborne : PlayerState.Idle);
    }
    updateBlockKind(w, b, dir, airborne);
    return;
  }

  w[b + P_INVULN] = InvulnKind.None;

  switch (st) {
    case PlayerState.PreJump: {
      const f = ((w[b + P_STATE_FRAME] as number) + 1) | 0;
      w[b + P_STATE_FRAME] = f;
      if (f >= PREJUMP_FRAMES) {
        launchJump(w, b, co, dir, facing, a);
      }
      break;
    }

    case PlayerState.Landing: {
      const f = ((w[b + P_STATE_FRAME] as number) + 1) | 0;
      w[b + P_STATE_FRAME] = f;
      if (f >= LANDING_FRAMES) setState(w, b, PlayerState.Idle);
      break;
    }

    case PlayerState.Knockdown: {
      const f = ((w[b + P_STATE_FRAME] as number) + 1) | 0;
      w[b + P_STATE_FRAME] = f;
      w[b + P_INVULN] = InvulnKind.Full;
      if (f >= KNOCKDOWN_FRAMES) setState(w, b, PlayerState.Wakeup);
      break;
    }

    case PlayerState.DashFwd: {
      const f = ((w[b + P_STATE_FRAME] as number) + 1) | 0;
      w[b + P_STATE_FRAME] = f;
      w[b + P_VEL_X] = facing * dashSpeed(w, co, a);
      if (f >= DASH_CANCEL_FROM) {
        w[b + P_STATE_FLAGS] = (w[b + P_STATE_FLAGS] as number) | StateFlag.CanCancel;
        if (tryGroundAction(w, b, co, dir, cur, pressed, facing, a, CancelBit.Dash | CancelBit.Normal | CancelBit.Special | CancelBit.Surge | CancelBit.Jump)) break;
      }
      if (f >= DASH_FRAMES) {
        w[b + P_VEL_X] = 0;
        w[b + P_STATE_FLAGS] = (w[b + P_STATE_FLAGS] as number) & ~StateFlag.CanCancel;
        setState(w, b, PlayerState.Idle);
      }
      break;
    }

    case PlayerState.Backdash: {
      const f = ((w[b + P_STATE_FRAME] as number) + 1) | 0;
      w[b + P_STATE_FRAME] = f;
      const noInvuln = (fractureFxMask(w, b, co) & FractureFxBit.BackdashNoInvuln) !== 0;
      w[b + P_INVULN] = f <= BACKDASH_INVULN && !noInvuln ? InvulnKind.Strike : InvulnKind.None;
      if (f <= 10) {
        w[b + P_VEL_X] = -facing * mulQ(dashSpeed(w, co, a), 58982); // 0.9 × dash
      } else {
        w[b + P_VEL_X] = mulQ(w[b + P_VEL_X] as number, 52428); // 0.8/klatkę
      }
      if (f >= BACKDASH_FRAMES) {
        w[b + P_VEL_X] = 0;
        setState(w, b, PlayerState.Idle);
      }
      break;
    }

    case PlayerState.Brace: {
      const f = ((w[b + P_STATE_FRAME] as number) + 1) | 0;
      w[b + P_STATE_FRAME] = f;
      w[b + P_VEL_X] = 0;
      // Brace, który nic nie wchłonął, ma dłuższe recovery (GDD §3.3).
      if (f >= BRACE_TOTAL + BRACE_WHIFF_RECOVERY) setState(w, b, PlayerState.Idle);
      break;
    }

    case PlayerState.Attack: {
      tickAttack(w, b, co, dir, cur, pressed, facing, airborne, a);
      break;
    }

    case PlayerState.Airborne: {
      w[b + P_STATE_FRAME] = ((w[b + P_STATE_FRAME] as number) + 1) | 0;
      tryAirAction(w, b, co, dir, cur, pressed, facing, a);
      break;
    }

    case PlayerState.Wakeup: {
      const f = ((w[b + P_STATE_FRAME] as number) + 1) | 0;
      w[b + P_STATE_FRAME] = f;
      if (f >= WAKEUP_FRAMES) setState(w, b, PlayerState.Idle);
      else break;
      tryGroundAction(w, b, co, dir, cur, pressed, facing, a, -1);
      break;
    }

    default: {
      // Idle / WalkFwd / WalkBack / Crouch
      w[b + P_STATE_FRAME] = ((w[b + P_STATE_FRAME] as number) + 1) | 0;
      if (!tryGroundAction(w, b, co, dir, cur, pressed, facing, a, -1)) {
        groundMovement(w, b, co, dir, facing, a);
      }
      break;
    }
  }

  updateTapTimer(w, b, dir, pressed !== 0);
  updateBlockKind(w, b, dir, ((w[b + P_STATE_FLAGS] as number) & StateFlag.Airborne) !== 0);
}

// ---------------------------------------------------------------------------
// Akcje
// ---------------------------------------------------------------------------

/** Chodzenie, kucanie, stanie. Ustawia prędkość poziomą i stan. */
function groundMovement(w: Int32Array, b: number, co: number, dir: number, facing: number, a: number): void {
  const speed = walkSpeed(w, b, co, a);
  if (isDown(dir)) {
    setStateIfNew(w, b, PlayerState.Crouch);
    w[b + P_VEL_X] = 0;
    return;
  }
  if (isForward(dir)) {
    setStateIfNew(w, b, PlayerState.WalkFwd);
    w[b + P_VEL_X] = facing * speed;
    return;
  }
  if (isBack(dir)) {
    setStateIfNew(w, b, PlayerState.WalkBack);
    w[b + P_VEL_X] = -facing * mulQ(speed, 52428); // chodzenie w tył 0.8× (footsies)
    return;
  }
  setStateIfNew(w, b, PlayerState.Idle);
  w[b + P_VEL_X] = 0;
}

function setStateIfNew(w: Int32Array, b: number, st: number): void {
  if ((w[b + P_STATE] as number) !== st) setState(w, b, st);
  else w[b + P_STATE_FLAGS] = st === PlayerState.Crouch
    ? (w[b + P_STATE_FLAGS] as number) | StateFlag.Crouching
    : (w[b + P_STATE_FLAGS] as number) & ~StateFlag.Crouching;
}

/**
 * Próba rozpoczęcia akcji z ziemi. Zwraca true, jeśli akcja ruszyła.
 * `cancelMask === -1` znaczy stan wolny (bez ograniczeń cancelu).
 */
function tryGroundAction(
  w: Int32Array,
  b: number,
  co: number,
  dir: number,
  cur: number,
  pressed: number,
  facing: number,
  a: number,
  cancelMask: number,
): boolean {
  const crouching = isDown(dir);

  const idx = findMove(w, b, co, dir, cur, pressed, false, crouching, cancelMask);
  if (idx >= 0) {
    startMove(w, b, co, idx);
    return true;
  }

  // Brace — mechanika uniwersalna, nie ma jej w contencie (GDD §3.3).
  if (
    (pressed & InputBit.Brace) !== 0 &&
    (cancelMask === -1 || (cancelMask & CancelBit.Normal) !== 0) &&
    (fractureFxMask(w, b, co) & FractureFxBit.LoseBrace) === 0
  ) {
    setState(w, b, PlayerState.Brace);
    w[b + P_VEL_X] = 0;
    return true;
  }

  if (isUp(dir) && (cancelMask === -1 || (cancelMask & CancelBit.Jump) !== 0)) {
    setState(w, b, PlayerState.PreJump);
    w[b + P_VEL_X] = 0;
    return true;
  }

  if (cancelMask === -1 || (cancelMask & CancelBit.Dash) !== 0) {
    // Drugie tapnięcie musi być DOKŁADNIE kierunkiem kardynalnym (6 albo 4),
    // nie „czymkolwiek w przód/tył". Patrz `updateTapTimer` — przekątne należą
    // do motion inputów i nie mają prawa wywołać dasha.
    //
    // …i musi być TAPNIĘCIEM, czyli świeżym wychyleniem, a nie kierunkiem
    // TRZYMANYM od poprzedniej klatki. `updateTapTimer` uzbraja okno na zboczu
    // 5→6, więc bez tego warunku pierwsze wychylenie uzbrajało okno, a druga
    // klatka tego samego przytrzymania od razu je odpalała: każde „w przód"
    // zamieniało się w dash po jednej klatce chodzenia, a walk speed (i cała
    // gra w footsies z GDD §3 P3, oraz kara −20% za frakturę Nóg z §4.2)
    // przestawał mieć jakiekolwiek znaczenie.
    const fresh = dirAt(w, b, 1) !== dir;
    const tap = w[b + P_TAP_DIR] as number;
    if (fresh && (w[b + P_TAP_TIMER] as number) > 0 && tap === 6 && dir === 6) {
      setState(w, b, PlayerState.DashFwd);
      w[b + P_TAP_TIMER] = 0;
      w[b + P_TAP_DIR] = 0;
      return true;
    }
    if (fresh && (w[b + P_TAP_TIMER] as number) > 0 && tap === 4 && dir === 4) {
      setState(w, b, PlayerState.Backdash);
      w[b + P_TAP_TIMER] = 0;
      w[b + P_TAP_DIR] = 0;
      w[b + P_VEL_X] = -facing * mulQ(dashSpeed(w, co, a), 58982);
      return true;
    }
  }

  return false;
}

/** Akcje w powietrzu: atak, double jump, air dash. */
function tryAirAction(
  w: Int32Array,
  b: number,
  co: number,
  dir: number,
  cur: number,
  pressed: number,
  facing: number,
  a: number,
): void {
  const idx = findMove(w, b, co, dir, cur, pressed, true, false, -1);
  if (idx >= 0) {
    startMove(w, b, co, idx);
    return;
  }
  if (isUp(dir) && (w[b + P_AIR_JUMPS] as number) > 0 && (pressed & 0xf) !== 0) {
    w[b + P_AIR_JUMPS] = ((w[b + P_AIR_JUMPS] as number) - 1) | 0;
    w[b + P_VEL_Y] = -jumpVelocity(co, a);
  }
}

/** Wybicie w powietrze po pre-jumpie. */
function launchJump(w: Int32Array, b: number, co: number, dir: number, facing: number, a: number): void {
  const air = contentLoaded() ? charField(co, CH_AIR_OPTIONS) : 0;
  setState(w, b, PlayerState.Airborne);
  setAirborne(w, b, true);
  w[b + P_VEL_Y] = -jumpVelocity(co, a);
  w[b + P_AIR_JUMPS] = (air & AirOptionBit.DoubleJump) !== 0 ? 1 : 0;
  w[b + P_AIR_DASHES] = (air & AirOptionBit.AirDash) !== 0 ? 1 : 0;
  const drift = mulQ(walkSpeed(w, b, co, a), JUMP_DRIFT);
  if (isForward(dir)) w[b + P_VEL_X] = facing * drift;
  else if (isBack(dir)) w[b + P_VEL_X] = -facing * drift;
  else w[b + P_VEL_X] = 0;
}

/** Przebieg ruchu: startup → active → recovery, z obsługą cancelów. */
function tickAttack(
  w: Int32Array,
  b: number,
  co: number,
  dir: number,
  cur: number,
  pressed: number,
  facing: number,
  airborne: boolean,
  a: number,
): void {
  const idx = w[b + P_MOVE_ID] as number;
  if (idx < 0 || !contentLoaded()) {
    setState(w, b, airborne ? PlayerState.Airborne : PlayerState.Idle);
    return;
  }
  const mo = moveRecord(co, idx);
  const frame = ((w[b + P_MOVE_FRAME] as number) + 1) | 0;
  w[b + P_MOVE_FRAME] = frame;
  w[b + P_STATE_FRAME] = ((w[b + P_STATE_FRAME] as number) + 1) | 0;

  const props = moveField(mo, MV_PROPERTIES);
  const startup = moveStartup(w, b, mo);
  const active = moveField(mo, MV_ACTIVE);
  // Długość ruchu liczona PRZED efektem Sever Artu: odrzucenie segmentu
  // źródłowego zdejmuje +2f startupu, więc ruch skróciłby sam siebie w połowie.
  const total = moveTotal(w, b, mo);

  // Sever Art (GDD §8.2) — efekt zapada na klatce końca startupu, nie przy
  // wciśnięciu: te 5 klatek to okno, w którym przeciwnik może to przerwać.
  // Samo prawo do użycia (`P_SEVER_USED`) jest już zużyte w `startMove` —
  // zasób płaci się za wywołanie, nie za skuteczność, jak przy każdym Surge.
  if (moveField(mo, MV_REQ_FRACTURE) > 0 && frame === startup) {
    severSegment(w, b, co);
  }

  // Własność Invuln daje nietykalność od pierwszej klatki do końca startupu
  // + 1 (GDD §8.2: 623H o 6f startupu ma i1–7).
  if ((props & MovePropBit.Invuln) !== 0 && frame <= startup + 1) {
    w[b + P_INVULN] = InvulnKind.Full;
  }

  if (!airborne && (props & MovePropBit.Advance) === 0) w[b + P_VEL_X] = 0;

  // Cancel: dozwolony po potwierdzonym trafieniu/bloku, od klatki aktywnej.
  const hitMask = w[b + P_HIT_MASK] as number;
  if (hitMask !== 0 && frame >= startup) {
    const blocked = (hitMask >> HIT_MASK_BLOCK_SHIFT) !== 0;
    const mask = blocked ? moveField(mo, MV_CANCEL_ON_BLOCK) : moveField(mo, MV_CANCEL_ON_HIT);
    if (mask !== 0) {
      const started = airborne
        ? findMove(w, b, co, dir, cur, pressed, true, false, mask)
        : findMove(w, b, co, dir, cur, pressed, false, isDown(dir), mask);
      if (started >= 0) {
        startMove(w, b, co, started);
        return;
      }
      if ((mask & CancelBit.Jump) !== 0 && isUp(dir) && !airborne) {
        setState(w, b, PlayerState.PreJump);
        return;
      }
    }
  }

  if (frame > total) {
    w[b + P_ARMOR] = 0;
    setState(w, b, airborne ? PlayerState.Airborne : PlayerState.Idle);
  } else if (active > 0 && frame >= startup + active) {
    w[b + P_ARMOR] = 0;
  }
}

/**
 * Okno podwójnego tapnięcia kierunku (dash / backdash).
 *
 * Reguła: **kardynalny kierunek wychodzący z neutralu, a oczekiwanie na drugie
 * tapnięcie przeżywa wyłącznie neutral.**
 *
 * Wcześniej okno uzbrajało się na dowolnym wejściu „w przód"/„w tył", czyli
 * także na przekątnych 1 i 3. Skutek był taki, że KAŻDY motion input na 214
 * (`214M Blade Guard`, `214L Silent Step`, `214214 R Sever: Molt`) zamieniał
 * się w backdash na trzeciej klatce sekwencji — 1 uzbrajało okno, 4 je
 * odpalało, a ruch nigdy nie dochodził do skutku. Tak samo 236 zamieniało się
 * w dash forward, jeśli gracz spóźnił przycisk o klatkę.
 *
 * Stąd oba warunki: przekątna kasuje uzbrojone okno (gracz robi motion, nie
 * double tap), a uzbroić je może tylko czyste 6 albo 4 puszczone z neutralu.
 */
function updateTapTimer(w: Int32Array, b: number, dir: number, _pressed: boolean): void {
  const t = w[b + P_TAP_TIMER] as number;
  if (t > 0) w[b + P_TAP_TIMER] = t - 1;
  else w[b + P_TAP_DIR] = 0;

  const armed = w[b + P_TAP_DIR] as number;
  if (armed !== 0 && dir !== 5 && dir !== armed) {
    w[b + P_TAP_DIR] = 0;
    w[b + P_TAP_TIMER] = 0;
    return;
  }

  // dirAt(…, 0) to bieżąca klatka (pushDir już ją dopisał), więc 1 to poprzednia
  if (dirAt(w, b, 1) !== 5) return;
  if (dir !== 6 && dir !== 4) return;
  if (armed === dir) return;
  w[b + P_TAP_DIR] = dir;
  w[b + P_TAP_TIMER] = TAP_WINDOW;
}

/** Atak jest w klatkach aktywnych (czyta combat). */
export function isMoveActiveNow(w: Int32Array, b: number, mo: number): boolean {
  if ((w[b + P_STATE] as number) !== PlayerState.Attack) return false;
  const frame = w[b + P_MOVE_FRAME] as number;
  const startup = moveStartup(w, b, mo);
  const active = moveField(mo, MV_ACTIVE);
  return active > 0 && frame >= startup && frame < startup + active;
}

/** Czy gracz jest w startupie ruchu (counter hit — GDD §6). */
export function isInStartup(w: Int32Array, b: number, mo: number): boolean {
  if ((w[b + P_STATE] as number) !== PlayerState.Attack) return false;
  return (w[b + P_MOVE_FRAME] as number) < moveStartup(w, b, mo);
}

/** Czy gracz jest w recovery ruchu (punish counter — GDD §6). */
export function isInRecovery(w: Int32Array, b: number, mo: number): boolean {
  if ((w[b + P_STATE] as number) !== PlayerState.Attack) return false;
  const startup = moveStartup(w, b, mo);
  const active = moveField(mo, MV_ACTIVE);
  return (w[b + P_MOVE_FRAME] as number) >= startup + active;
}

export { foe, MoveAttrBit, MovePropBit };
