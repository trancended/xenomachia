// Rozstrzyganie trafień: AABB, blok, Brace, armor, nietykalność, formuła
// obrażeń GDD §6, hitstun/blockstun/hitstop, knockback, Rend i generacja SURGE.
//
// KOLEJNOŚĆ ROZSTRZYGANIA JEST KONTRAKTEM (docs/02-DETERMINIZM.md §6 punkt 2):
// indeks gracza rosnąco → indeks hitboxa rosnąco. Nigdy „ten, który znalazł się
// pierwszy", nigdy kolejność wynikająca z pozycji na arenie.
//
// Dlatego klatka jest rozstrzygana w DWÓCH FAZACH:
//
//   1. wykrycie — dla gracza 0, potem 1, po hitboxach rosnąco, ustalamy CO
//      trafiło, nie zmieniając ani jednego bajtu stanu poza notatnikiem;
//   2. zastosowanie — w tej samej kolejności nakładamy skutki.
//
// Bez rozdzielenia faz gracz 0 wpychałby gracza 1 w hitstun, zanim hitbox
// gracza 1 zdążyłby zostać sprawdzony, i wymiana ciosów (trade) byłaby
// niemożliwa — a co gorsza, WYNIK ZALEŻAŁBY OD KOLEJNOŚCI PĘTLI, czyli od
// czegoś, co nie jest regułą gry. To jest dokładnie ta klasa błędu, która
// w rollbacku daje desync widoczny kilkaset klatek po przyczynie.
//
// Układ pudełek (kontrakt z renderem, patrz `render/src/dev/mock-read.ts`):
// współrzędne to ŚRODEK pudełka, `w`/`h` to pełne wymiary, `x` hitboxa jest
// lustrzane względem facing, `y` rośnie w dół (0 = podłoga).

import {
  MAX_PLAYERS,
  MAX_SEGMENTS,
  playerBase,
  H_HITSPARK_SEQ,
  P_POS_X,
  P_POS_Y,
  P_VEL_X,
  P_VEL_Y,
  P_FACING,
  P_STATE,
  P_STATE_FRAME,
  P_STATE_FLAGS,
  P_VIT,
  P_SURGE,
  P_STUN,
  P_HITSTOP,
  P_STUN_KIND,
  P_COMBO_HITS,
  P_COMBO_DMG,
  P_COMBO_SCALE,
  P_PRORATION,
  P_JUGGLE,
  P_MOVE_ID,
  P_MOVE_FRAME,
  P_SEG_FLAGS,
  P_HIT_MASK,
  P_ARMOR,
  P_INVULN,
  P_BLOCK_KIND,
  P_PUSH_W,
  P_PUSH_H,
  P_ADAPT_A,
  P_FRACTURES,
  P_SURGE_STACK_MAX,
  P_WALL_DIST,
  P_LAST_HIT_SEG,
  P_EXCISION_READY,
  PlayerState,
  StateFlag,
  StunKind,
  BlockKind,
  InvulnKind,
  SegmentFlag,
  MoveAttrBit,
  MovePropBit,
  MoveEnvBit,
  EnvStatBit,
  FractureFxBit,
  InputBit,
  SURGE_PER_BAR,
  CH_DEFENSE,
  MV_ACTIVE,
  MV_DAMAGE,
  MV_REND,
  MV_PRORATION,
  MV_ATTRIBUTES,
  MV_PROPERTIES,
  MV_SOURCE_SEG,
  MV_SURGE_COST,
  MV_HITBOX_COUNT,
  MV_BUTTONS,
  MV_ARMOR_START,
  MV_ARMOR_END,
  HB_FRAME_START,
  HB_FRAME_END,
  HB_X,
  HB_Y,
  HB_W,
  HB_H,
  HB_HITSTUN,
  HB_BLOCKSTUN,
  HB_KB_X,
  HB_KB_Y,
  HB_HITSTOP,
  HB_REND,
  HG_FRAME_START,
  HG_FRAME_END,
  HG_COUNT,
  HX_X,
  HX_Y,
  HX_W,
  HX_H,
  HX_SEGMENT,
  SG_FRACTURE_FX,
  SG_WALK_PENALTY,
  AR_ENV_LAMBDA,
} from '@xeno/proto';

import { ONE, mulQ, absQ, toInt, fromInt, maxQ } from './fixed.ts';
import {
  moveRecord,
  moveField,
  hitboxRecord,
  hitboxField,
  hurtGroupCount,
  hurtGroupRecord,
  hurtGroupField,
  hurtBoxRecord,
  charField,
  arenaField,
  segCount,
  segField,
  perFrame,
  contentLoaded,
} from './content.ts';
import { charOffOf, arenaOff, foe, isSegImpaired, fractureFxMask } from './state.ts';
import {
  moveHitboxShift,
  setState,
  isInStartup,
  isInRecovery,
  moveStartup,
  BRACE_STARTUP,
  BRACE_TOTAL,
  BRACE_WHIFF_RECOVERY,
  HIT_MASK_BLOCK_SHIFT,
} from './fsm.ts';
import { applyRend, rendScale, ADRENALINE_SURGE_BONUS } from './morphology.ts';
import { envMoveA, envStatA } from './adapt.ts';
import { P_SURGE_FRAC } from './slots.ts';
import { triggerExcision } from './round.ts';

// ---------------------------------------------------------------------------
// Stałe formuły — GDD §6 i §3.3/§4.4
// ---------------------------------------------------------------------------

/** S(n) = max(0.10, 0.92^max(0, n−3)) — pierwsze trzy trafienia bez skalowania. */
export const COMBO_SCALE_STEP = 60293; // 0.92
export const COMBO_SCALE_MIN = 6553; // 0.10
export const COMBO_FREE_HITS = 3;

/** M_counter: counter hit i punish counter (trafienie w recovery). */
export const M_COUNTER = 78643; // 1.20
export const M_PUNISH = 88473; // 1.35

/** M_frac: ruch z sfrakturowanego segmentu robi −25% obrażeń. */
export const M_FRACTURE = 49152; // 0.75

/** Chip damage — tylko Surge Arts (GDD §3.3). */
export const CHIP_RATIO = 8192; // 0.125

/** Pushback bloku jako ułamek knockbacku trafienia. */
const BLOCK_PUSHBACK = 32768; // 0.5

/** Bonus stun i knockbacku za wallsplat na counterze (GDD §8.2: 5H). */
const WALLSPLAT_STUN = 12;
const WALLSPLAT_RANGE = fromInt(2);

/** Zasięg, w którym `H` staje się EXCISION (GDD §7: „w bliskim dystansie"). */
const EXCISION_RANGE = fromInt(3);

/** SURGE: 3% zadanych obrażeń dla bijącego, 5% dla bitego (GDD §4.4). */
const SURGE_ON_DEAL = 1966; // 0.03
const SURGE_ON_TAKE = 3276; // 0.05
/** Whiff: 2 SURGE. Udany Brace: 25 SURGE. */
const SURGE_ON_WHIFF = 2;
const SURGE_ON_BRACE = 25;
/** ΔSURGE × (0.85 + 0.30 · Λ). */
const SURGE_LAMBDA_BASE = 55705; // 0.85
const SURGE_LAMBDA_SLOPE = 19660; // 0.30

/** Brace odbiera atakującemu inicjatywę: +4f recovery (GDD §3.3). */
const BRACE_PUNISH_FRAMES = 4;

/** Pasy domyślnego hurtboxa jako ułamki wysokości pushboxa (od stóp w górę). */
const BAND_LEGS_MID = 13107; // 0.20
const BAND_LEGS_HALF = 13107; // 0.20
const BAND_TORSO_MID = 36700; // 0.56
const BAND_TORSO_HALF = 10485; // 0.16
const BAND_HEAD_MID = 56360; // 0.86
const BAND_HEAD_HALF = 9175; // 0.14

/** Kucanie obniża sylwetkę — inaczej overhead nie ma czego karać. */
const CROUCH_HEIGHT = 42598; // 0.65

/** Bity `P_HIT_MASK` 16..23: indeks hitboxa (+1), który trafił jako ostatni. */
const HIT_MASK_BOX_SHIFT = 16;
const HIT_MASK_TARGETS = 0xff;

// ---------------------------------------------------------------------------
// Notatnik klatki.
//
// Zapisywany i odczytywany W CAŁOŚCI w obrębie jednej klatki, więc NIE jest
// stanem symulacji — rollback nie ma tu czego cofać, a resymulacja zapisze
// dokładnie to samo. Istnieje wyłącznie po to, żeby `tick()` nie alokował
// (docs/02-DETERMINIZM.md §1, ostatni wiersz tabeli). Ten sam wzorzec co
// `FROZEN_VX` w index.ts.
// ---------------------------------------------------------------------------

const OUT_NONE = 0;
const OUT_HIT = 1;
const OUT_BLOCK = 2;
const OUT_ARMOR = 3;
const OUT_BRACE = 4;

const RES_KIND = new Int32Array(MAX_PLAYERS);
const RES_HITBOX = new Int32Array(MAX_PLAYERS); // offset rekordu hitboxa
const RES_BOX_INDEX = new Int32Array(MAX_PLAYERS);
const RES_SEGMENT = new Int32Array(MAX_PLAYERS);
const RES_STUN_KIND = new Int32Array(MAX_PLAYERS);

/**
 * Offset rekordu ruchu i stan „w powietrzu" ATAKUJĄCEGO, zapamiętane w fazie
 * wykrycia.
 *
 * Nie wolno ich odczytać ponownie w fazie zastosowania: przy wymianie ciosów
 * (trade) `apply` gracza 0 wpycha gracza 1 w hitstun, a `setState` kasuje mu
 * przy okazji `P_MOVE_ID` (−1) i potrafi zmienić flagę Airborne. Ponowny odczyt
 * dawał `moveRecord(co, −1)`, czyli offset spod tablicy ruchów — obrażenia
 * liczone z przypadkowych słów bufora contentu. Deterministycznie, więc fuzz
 * tego nie widzi; w meczu widać to jako trade, w którym jedna strona dostaje
 * pełny cios, a druga 1 punkt.
 */
const RES_MOVE = new Int32Array(MAX_PLAYERS);
const RES_AIRBORNE = new Int32Array(MAX_PLAYERS);

/** Pudełka obrony jednego gracza: [cx, cy, halfW, halfH, segment] × count. */
const MAX_HURT_BOXES = 12;
export const HURT_STRIDE = 5;
const HURT = new Int32Array(MAX_HURT_BOXES * HURT_STRIDE);

/**
 * Pudełka ataku jednego gracza CZYNNE w tej klatce:
 * [cx, cy, halfW, halfH, indeks hitboxa, offset rekordu] × count.
 *
 * Pojemność z zapasem: najbogatszy ruch w contencie ma 5 hitboxów (Thousand
 * Cuts), a tu i tak lądują wyłącznie te CZYNNE w danej klatce.
 */
const MAX_HIT_BOXES = 16;
export const HIT_STRIDE = 6;
const HIT = new Int32Array(MAX_HIT_BOXES * HIT_STRIDE);

/** Wspólne pola obu tablic. Wszystko w Q16.16, `cx`/`cy` to ŚRODEK pudełka. */
export const BOX_CX = 0;
export const BOX_CY = 1;
export const BOX_HW = 2;
export const BOX_HH = 3;
/** `HURT`: indeks segmentu morfologii, w który trafia cios w to pudełko. */
export const HURT_SEGMENT = 4;
/** `HIT`: indeks hitboxa w ruchu (ten z maski `P_HIT_MASK`). */
export const HIT_INDEX = 4;
/** `HIT`: offset rekordu hitboxa w buforze contentu. */
export const HIT_RECORD = 5;

/** Odczyt pudełka obrony `k` — dla `read.ts`, bez wydawania tablicy na zewnątrz. */
export function hurtBoxWord(k: number, field: number): number {
  return HURT[k * HURT_STRIDE + field] as number;
}

/** Odczyt pudełka ataku `k` — jak wyżej. */
export function hitBoxWord(k: number, field: number): number {
  return HIT[k * HIT_STRIDE + field] as number;
}

// ---------------------------------------------------------------------------
// Segmenty domyślnego hurtboxa
//
// ZAŚLEPKA KONTRAKTU: content opisuje segment tylko dla hurtboxów NADPISYWANYCH
// (wystawiona kosa w trakcie 5H). Dla sylwetki w spoczynku nie ma żadnej
// definicji, a bez segmentu Rend nie ma w co trafić — czyli filar P2 z GDD §2
// nie działa. Do czasu dopisania `hurtboxes` per postać w kontrakcie wyliczamy
// przypisanie Z DANYCH, nie ze stałych: segment „nogi" to ten, który przy
// frakturze zabiera walk speed albo invuln backdasha, segment „głowa" to ten,
// który zabiera Brace, a tułów to pierwszy od końca, który nie robi ani jednego,
// ani drugiego. Dla TZAR-EKHA i VOR'KALA daje to Odwłok — czyli to, co trzeba.
// ---------------------------------------------------------------------------

function torsoSegment(co: number): number {
  const n = segCount(co);
  for (let s = n - 1; s >= 0; s--) {
    if (segField(co, s, SG_WALK_PENALTY) > 0) continue;
    const fx = segField(co, s, SG_FRACTURE_FX);
    if ((fx & (FractureFxBit.LoseBrace | FractureFxBit.BackdashNoInvuln)) !== 0) continue;
    return s;
  }
  return 0;
}

function legsSegment(co: number): number {
  const n = segCount(co);
  for (let s = 0; s < n; s++) {
    if (segField(co, s, SG_WALK_PENALTY) > 0) return s;
    if ((segField(co, s, SG_FRACTURE_FX) & FractureFxBit.BackdashNoInvuln) !== 0) return s;
  }
  return torsoSegment(co);
}

function headSegment(co: number): number {
  const n = segCount(co);
  for (let s = 0; s < n; s++) {
    if ((segField(co, s, SG_FRACTURE_FX) & FractureFxBit.LoseBrace) !== 0) return s;
  }
  return torsoSegment(co);
}

// ---------------------------------------------------------------------------
// Pudełka
// ---------------------------------------------------------------------------

/** Czy dwa prostokąty (środek + półwymiary) zachodzą na siebie. */
function overlaps(
  ax: number,
  ay: number,
  ahw: number,
  ahh: number,
  bx: number,
  by: number,
  bhw: number,
  bhh: number,
): boolean {
  return absQ((ax - bx) | 0) < ((ahw + bhw) | 0) && absQ((ay - by) | 0) < ((ahh + bhh) | 0);
}

/** Dopisuje pudełko do `HURT`. Zwraca nową liczbę pudełek. Bez alokacji. */
function putHurt(n: number, cx: number, cy: number, hw: number, hh: number, seg: number): number {
  if (n >= MAX_HURT_BOXES) return n;
  const o = n * HURT_STRIDE;
  HURT[o + BOX_CX] = cx;
  HURT[o + BOX_CY] = cy;
  HURT[o + BOX_HW] = hw;
  HURT[o + BOX_HH] = hh;
  HURT[o + HURT_SEGMENT] = seg;
  return n + 1;
}

/**
 * Wypełnia `HURT` pudełkami obrony gracza `p` i zwraca ich liczbę.
 *
 * Sylwetka bazowa jest ZAWSZE, a grupy z contentu DOKŁADAJĄ się do niej.
 * Mimo nazwy `hurtboxOverrides` dane opisują wystawioną kończynę (1.9 × 0.8 u
 * przy pushboxie 1.05 × 2.6 u), nie zamiennik całego ciała — potraktowanie ich
 * jako zamiennika robiłoby z każdego 5H klatki prawie-nietykalności.
 */
export function buildHurtBoxes(w: Int32Array, p: number): number {
  const b = playerBase(p);
  const co = charOffOf(w, p);
  const px = w[b + P_POS_X] as number;
  const py = w[b + P_POS_Y] as number;
  const facing = (w[b + P_FACING] as number) < 0 ? -1 : 1;
  const pw = w[b + P_PUSH_W] as number;
  const crouching = ((w[b + P_STATE_FLAGS] as number) & StateFlag.Crouching) !== 0;
  const ph = crouching ? mulQ(w[b + P_PUSH_H] as number, CROUCH_HEIGHT) : (w[b + P_PUSH_H] as number);
  const halfW = pw >> 1;

  // `putHurt` zamiast domknięcia: strzałka `const put = (…) => {…}` czytała się
  // ładniej, ale ALOKOWAŁA — domknięcie plus kontekst na przechwycone `n`, przy
  // każdym wywołaniu, czyli dwa razy na klatkę w `tick()` (a od `SimRead.boxes()`
  // jeszcze częściej). docs/02-DETERMINIZM.md §1, ostatni wiersz tabeli.
  let n = 0;
  n = putHurt(n, px, (py - mulQ(ph, BAND_LEGS_MID)) | 0, halfW, mulQ(ph, BAND_LEGS_HALF), legsSegment(co));
  n = putHurt(n, px, (py - mulQ(ph, BAND_TORSO_MID)) | 0, halfW, mulQ(ph, BAND_TORSO_HALF), torsoSegment(co));
  n = putHurt(n, px, (py - mulQ(ph, BAND_HEAD_MID)) | 0, halfW, mulQ(ph, BAND_HEAD_HALF), headSegment(co));

  const idx = w[b + P_MOVE_ID] as number;
  if (idx < 0 || !contentLoaded()) return n;

  const mo = moveRecord(co, idx);
  const frame = (w[b + P_MOVE_FRAME] as number) - moveHitboxShift(w, b, mo);
  const groups = hurtGroupCount(mo);
  for (let g = 0; g < groups; g++) {
    const go = hurtGroupRecord(mo, g);
    if (go < 0) continue;
    if (frame < hurtGroupField(go, HG_FRAME_START) || frame > hurtGroupField(go, HG_FRAME_END)) continue;
    const count = hurtGroupField(go, HG_COUNT);
    for (let i = 0; i < count; i++) {
      const xo = hurtBoxRecord(go, i);
      n = putHurt(
        n,
        (px + facing * hurtGroupField(xo, HX_X)) | 0,
        (py + hurtGroupField(xo, HX_Y)) | 0,
        hurtGroupField(xo, HX_W) >> 1,
        hurtGroupField(xo, HX_H) >> 1,
        hurtGroupField(xo, HX_SEGMENT),
      );
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
// Obrona
// ---------------------------------------------------------------------------

/** Czy da się to zablokować przy danym rodzaju bloku (GDD §3.3). */
function blockCovers(attr: number, kind: number): boolean {
  if ((attr & (MoveAttrBit.Unblockable | MoveAttrBit.CommandGrab)) !== 0) return false;
  if (kind === BlockKind.None) return false;
  if ((attr & MoveAttrBit.Low) !== 0) return kind === BlockKind.Crouching;
  if ((attr & MoveAttrBit.Overhead) !== 0) return kind === BlockKind.Standing;
  return true;
}

/** Czy nietykalność obrońcy pokrywa ten atak. */
function invulnCovers(inv: number, attr: number): boolean {
  if (inv === InvulnKind.None) return false;
  if ((attr & MoveAttrBit.CommandGrab) !== 0) return (inv & InvulnKind.Throw) !== 0;
  if ((inv & InvulnKind.Strike) !== 0) return true;
  if ((attr & MoveAttrBit.Low) !== 0) return (inv & InvulnKind.Low) !== 0;
  if ((attr & (MoveAttrBit.High | MoveAttrBit.Overhead)) !== 0) return (inv & InvulnKind.High) !== 0;
  return false;
}

/** Czy obrońca ma w tej klatce czynny armor (okno z contentu albo cały ruch). */
function armorActive(w: Int32Array, b: number, co: number): boolean {
  if ((w[b + P_ARMOR] as number) <= 0) return false;
  if ((w[b + P_STATE] as number) !== PlayerState.Attack) return false;
  const idx = w[b + P_MOVE_ID] as number;
  if (idx < 0) return false;
  const mo = moveRecord(co, idx);
  const start = moveField(mo, MV_ARMOR_START);
  if (start <= 0) return true; // brak okna w danych → armor na cały ruch
  const frame = (w[b + P_MOVE_FRAME] as number) - moveHitboxShift(w, b, mo);
  return frame >= start && frame <= moveField(mo, MV_ARMOR_END);
}

/** Czy obrońca stoi w czynnych klatkach Brace (GDD §3.3: i3–12). */
function braceActive(w: Int32Array, b: number): boolean {
  if ((w[b + P_STATE] as number) !== PlayerState.Brace) return false;
  const f = w[b + P_STATE_FRAME] as number;
  return f >= BRACE_STARTUP && f <= BRACE_TOTAL;
}

// ---------------------------------------------------------------------------
// Faza 1 — wykrycie
// ---------------------------------------------------------------------------

/** A dla własności ruchu: bit per ruch ALBO bit globalny postaci, nigdy oba. */
function envA(co: number, mo: number, a: number, charBit: number, moveBit: number): number {
  if (envMoveA(mo, a, moveBit) !== ONE) return a;
  return envStatA(co, a, charBit);
}

/**
 * Wypełnia `HIT` pudełkami ataku gracza `p` CZYNNYMI w tej klatce i zwraca ich
 * liczbę. Zero, gdy gracz nie atakuje albo ruch nie ma pudełka w tej klatce.
 *
 * JEDYNE miejsce w symulacji, które liczy geometrię hitboxa: `detect()` chodzi
 * po tej samej liście, co `SimRead.boxes()`. Dzięki temu overlay treningowy nie
 * może pokazać innego pudełka, niż to, na które reaguje walka — a o to właśnie
 * chodzi w docs/05-RENDER.md §8 („z bufora symulacji, nie z pozy").
 *
 * Filtry REGUŁOWE — maska „już trafiłem", blok, armor, nietykalność — zostają
 * w `detect()`. Pudełko jest czynne niezależnie od tego, czy ma w co trafić,
 * i overlay ma je narysować także wtedy, gdy trafienie nie dojdzie do skutku.
 */
export function buildHitBoxes(w: Int32Array, p: number): number {
  const b = playerBase(p);
  if (!contentLoaded()) return 0;
  if ((w[b + P_STATE] as number) !== PlayerState.Attack) return 0;
  const idx = w[b + P_MOVE_ID] as number;
  if (idx < 0) return 0;

  const co = charOffOf(w, p);
  const mo = moveRecord(co, idx);
  const count = moveField(mo, MV_HITBOX_COUNT);
  if (count <= 0) return 0;

  const px = w[b + P_POS_X] as number;
  const py = w[b + P_POS_Y] as number;
  const facing = (w[b + P_FACING] as number) < 0 ? -1 : 1;
  const a = w[b + P_ADAPT_A] as number;
  const aRange = envA(co, mo, a, EnvStatBit.Range, MoveEnvBit.Range);
  const frame = (w[b + P_MOVE_FRAME] as number) - moveHitboxShift(w, b, mo);

  let n = 0;
  for (let i = 0; i < count && n < MAX_HIT_BOXES; i++) {
    const hb = hitboxRecord(mo, i);
    if (frame < hitboxField(hb, HB_FRAME_START) || frame > hitboxField(hb, HB_FRAME_END)) continue;
    const o = n * HIT_STRIDE;
    HIT[o + BOX_CX] = (px + facing * mulQ(hitboxField(hb, HB_X), aRange)) | 0;
    HIT[o + BOX_CY] = (py + hitboxField(hb, HB_Y)) | 0;
    HIT[o + BOX_HW] = mulQ(hitboxField(hb, HB_W), aRange) >> 1;
    HIT[o + BOX_HH] = hitboxField(hb, HB_H) >> 1;
    HIT[o + HIT_INDEX] = i;
    HIT[o + HIT_RECORD] = hb;
    n++;
  }
  return n;
}

function detect(w: Int32Array, p: number): void {
  RES_KIND[p] = OUT_NONE;

  const hitCount = buildHitBoxes(w, p);
  if (hitCount === 0) return;

  const b = playerBase(p);
  const co = charOffOf(w, p);
  const mo = moveRecord(co, w[b + P_MOVE_ID] as number);

  const d = foe(p);
  const db = playerBase(d);
  if ((w[db + P_STATE] as number) === PlayerState.Dead) return;

  const hitMask = w[b + P_HIT_MASK] as number;
  const lastBox = (hitMask >>> HIT_MASK_BOX_SHIFT) - 1;
  const alreadyHit = (hitMask & ((1 << d) | (1 << (d + HIT_MASK_BLOCK_SHIFT)))) !== 0;

  const hurtCount = buildHurtBoxes(w, d);
  const attr = moveField(mo, MV_ATTRIBUTES);

  for (let k = 0; k < hitCount; k++) {
    const o = k * HIT_STRIDE;
    const i = HIT[o + HIT_INDEX] as number;

    // Wielotrafieniowe ruchy (Thousand Cuts — 5 hitboxów): maska „już trafiłem"
    // dotyczy KONKRETNEGO hitboxa, nie całego ruchu. Bez tego drugi i dalsze
    // pudełka nigdy by nie weszły i super trafiałby raz.
    if (alreadyHit && lastBox === i) continue;

    const hb = HIT[o + HIT_RECORD] as number;
    const hx = HIT[o + BOX_CX] as number;
    const hy = HIT[o + BOX_CY] as number;
    const hhw = HIT[o + BOX_HW] as number;
    const hhh = HIT[o + BOX_HH] as number;

    for (let j = 0; j < hurtCount; j++) {
      const u = j * HURT_STRIDE;
      if (
        !overlaps(
          hx,
          hy,
          hhw,
          hhh,
          HURT[u + BOX_CX] as number,
          HURT[u + BOX_CY] as number,
          HURT[u + BOX_HW] as number,
          HURT[u + BOX_HH] as number,
        )
      ) {
        continue;
      }

      RES_HITBOX[p] = hb;
      RES_BOX_INDEX[p] = i;
      RES_SEGMENT[p] = HURT[u + HURT_SEGMENT] as number;
      RES_MOVE[p] = mo;
      RES_AIRBORNE[p] = ((w[b + P_STATE_FLAGS] as number) & StateFlag.Airborne) !== 0 ? 1 : 0;

      if (invulnCovers(w[db + P_INVULN] as number, attr)) {
        RES_KIND[p] = OUT_NONE;
        return; // nietykalność zjada CAŁE trafienie, nie tylko to pudełko
      }
      if (braceActive(w, db) && (attr & (MoveAttrBit.PierceBrace | MoveAttrBit.CommandGrab)) === 0) {
        RES_KIND[p] = OUT_BRACE;
        return;
      }
      if (blockCovers(attr, w[db + P_BLOCK_KIND] as number)) {
        RES_KIND[p] = OUT_BLOCK;
        RES_STUN_KIND[p] = StunKind.Block;
        return;
      }
      if (armorActive(w, db, charOffOf(w, d)) && (attr & MoveAttrBit.CommandGrab) === 0) {
        RES_KIND[p] = OUT_ARMOR;
        RES_STUN_KIND[p] = StunKind.Hit;
        return;
      }

      RES_KIND[p] = OUT_HIT;
      RES_STUN_KIND[p] = counterKindOf(w, d, db);
      return;
    }
  }
}

/** Counter hit (startup) i punish counter (recovery) — GDD §6. */
function counterKindOf(w: Int32Array, d: number, db: number): number {
  if ((w[db + P_STATE] as number) !== PlayerState.Attack) return StunKind.Hit;
  const idx = w[db + P_MOVE_ID] as number;
  if (idx < 0) return StunKind.Hit;
  const mo = moveRecord(charOffOf(w, d), idx);
  if (isInRecovery(w, db, mo)) return StunKind.Punish;
  if (isInStartup(w, db, mo)) return StunKind.Counter;
  return StunKind.Hit;
}

// ---------------------------------------------------------------------------
// Formuła obrażeń — GDD §6
// ---------------------------------------------------------------------------

/** S(n) = max(0.10, 0.92^max(0, n−3)). Pętla, bo `Math.pow` jest zakazany. */
export function comboScale(n: number): number {
  let s = ONE;
  for (let i = COMBO_FREE_HITS; i < n; i++) {
    if (s <= COMBO_SCALE_MIN) return COMBO_SCALE_MIN;
    s = mulQ(s, COMBO_SCALE_STEP);
  }
  return s < COMBO_SCALE_MIN ? COMBO_SCALE_MIN : s;
}

/**
 * `D_n = D_base · P_start · S(n) · M_adapt · M_frac · M_counter · M_def`.
 * Zwraca liczbę CAŁKOWITĄ, obciętą w stronę zera (dodatnią, więc równoważnie
 * w dół — ale reguła jest ta sama co wszędzie).
 */
function damageOf(
  w: Int32Array,
  ab: number,
  aco: number,
  mo: number,
  db: number,
  dco: number,
  n: number,
  proration: number,
  stunKind: number,
  airborne: boolean,
): number {
  const base = moveField(mo, MV_DAMAGE);
  if (base <= 0) return 0;

  let d = fromInt(base);
  d = mulQ(d, proration);
  d = mulQ(d, comboScale(n));

  const a = w[ab + P_ADAPT_A] as number;
  const aDmg = airborne
    ? envA(aco, mo, a, EnvStatBit.AirDamage, MoveEnvBit.Damage)
    : envA(aco, mo, a, 0, MoveEnvBit.Damage);
  if (aDmg !== ONE) d = mulQ(d, aDmg);

  if (isSegImpaired(w, ab, moveField(mo, MV_SOURCE_SEG))) d = mulQ(d, M_FRACTURE);

  if (stunKind === StunKind.Counter) d = mulQ(d, M_COUNTER);
  else if (stunKind === StunKind.Punish) d = mulQ(d, M_PUNISH);

  const def = charField(dco, CH_DEFENSE);
  if (def > 0) d = mulQ(d, def);

  const out = toInt(d);
  return out > 0 ? out : 1;
}

// ---------------------------------------------------------------------------
// SURGE — GDD §4.4
// ---------------------------------------------------------------------------

/** ΔSURGE × (0.85 + 0.30 · Λ) × (1 + 0.15 · liczba własnych fraktur). */
function surgeGainFactor(w: Int32Array, b: number): number {
  const lambda = contentLoaded() ? arenaField(arenaOff(w), AR_ENV_LAMBDA) : ONE;
  const env = (SURGE_LAMBDA_BASE + mulQ(SURGE_LAMBDA_SLOPE, lambda)) | 0;
  const fractures = w[b + P_FRACTURES] as number;
  const adrenaline = (ONE + fractures * ADRENALINE_SURGE_BONUS) | 0;
  return mulQ(env, adrenaline);
}

/** Dopisuje SURGE w Q16.16, przenosząc część ułamkową między klatkami. */
function addSurge(w: Int32Array, b: number, amountQ: number): void {
  if (amountQ <= 0) return;
  const gain = mulQ(amountQ, surgeGainFactor(w, b));
  const acc = ((w[b + P_SURGE_FRAC] as number) + gain) | 0;
  const whole = acc >> 16;
  w[b + P_SURGE_FRAC] = acc & 0xffff;
  if (whole === 0) return;
  const max = (w[b + P_SURGE_STACK_MAX] as number) * SURGE_PER_BAR;
  const v = ((w[b + P_SURGE] as number) + whole) | 0;
  w[b + P_SURGE] = v > max ? max : v;
}

// ---------------------------------------------------------------------------
// Faza 2 — zastosowanie
// ---------------------------------------------------------------------------

function apply(w: Int32Array, p: number): void {
  const kind = RES_KIND[p] as number;
  if (kind === OUT_NONE) return;

  const b = playerBase(p);
  const d = foe(p);
  const db = playerBase(d);
  const aco = charOffOf(w, p);
  const dco = charOffOf(w, d);
  // Ruch i „w powietrzu" — z notatnika fazy wykrycia, NIE ze stanu: przy trade
  // stan atakującego zdążył już zmienić `apply` przeciwnika (patrz RES_MOVE).
  const mo = RES_MOVE[p] as number;
  const hb = RES_HITBOX[p] as number;
  const facing = (w[b + P_FACING] as number) < 0 ? -1 : 1;

  // Znacznik trafienia — konsumowany przez `fsm.tickAttack` (cancele) i przez
  // wykrywanie whiffa. Bity 16..23 trzymają indeks pudełka, żeby ruch
  // wielotrafieniowy mógł trafić ponownie NASTĘPNYM pudełkiem.
  const boxTag = ((RES_BOX_INDEX[p] as number) + 1) << HIT_MASK_BOX_SHIFT;

  if (kind === OUT_BRACE) {
    w[b + P_HIT_MASK] = (1 << (d + HIT_MASK_BLOCK_SHIFT)) | boxTag;
    addSurge(w, db, fromInt(SURGE_ON_BRACE));
    // Brace, który coś wchłonął, kończy się szybciej niż whiffnięty; atakujący
    // dostaje +4f recovery, co realizujemy hitstopem — jedyną istniejącą
    // w kontrakcie formą „ten gracz stoi N klatek".
    w[db + P_STATE_FRAME] = BRACE_WHIFF_RECOVERY;
    const stop = hitboxField(hb, HB_HITSTOP);
    w[b + P_HITSTOP] = (stop + BRACE_PUNISH_FRAMES) | 0;
    w[db + P_HITSTOP] = stop;
    w[H_HITSPARK_SEQ] = ((w[H_HITSPARK_SEQ] as number) + 1) | 0;
    return;
  }

  const blocked = kind === OUT_BLOCK;
  const armored = kind === OUT_ARMOR;
  const stunKind = RES_STUN_KIND[p] as number;
  const airborne = (RES_AIRBORNE[p] as number) !== 0;

  const n = ((w[b + P_COMBO_HITS] as number) + 1) | 0;
  if (n === 1) w[b + P_PRORATION] = moveField(mo, MV_PRORATION);
  const proration = w[b + P_PRORATION] as number;

  let dmg = damageOf(w, b, aco, mo, db, dco, n, proration, blocked ? StunKind.Block : stunKind, airborne);
  if (blocked) {
    // Chip damage tylko od Surge Artów (GDD §3.3).
    dmg = moveField(mo, MV_SURGE_COST) > 0 ? maxQ(1, mulQ(fromInt(dmg), CHIP_RATIO) >> 16) : 0;
  }

  if (dmg > 0) {
    const vit = ((w[db + P_VIT] as number) - dmg) | 0;
    w[db + P_VIT] = vit > 0 ? vit : 0;
  }

  // Rend — obrażenia Integrity. Blok chroni morfologię, armor już nie: armor
  // pochłania ogłuszenie, nie uszkodzenie ciała.
  if (!blocked) {
    const rendBase = hitboxField(hb, HB_REND) || moveField(mo, MV_REND);
    if (rendBase > 0) {
      const rend = toInt(mulQ(fromInt(rendBase), rendScale(n)));
      applyRend(w, db, RES_SEGMENT[p] as number, rend > 0 ? rend : 1);
    }
    w[db + P_LAST_HIT_SEG] = RES_SEGMENT[p] as number;
  }

  // Combo należy do ATAKUJĄCEGO (tak też czyta je `SimRead.playerCombo`).
  w[b + P_COMBO_HITS] = n;
  w[b + P_COMBO_DMG] = ((w[b + P_COMBO_DMG] as number) + dmg) | 0;
  w[b + P_COMBO_SCALE] = comboScale(n);

  const stop = hitboxField(hb, HB_HITSTOP);
  w[b + P_HITSTOP] = stop;
  w[db + P_HITSTOP] = stop;
  w[H_HITSPARK_SEQ] = ((w[H_HITSPARK_SEQ] as number) + 1) | 0;

  w[b + P_HIT_MASK] =
    (blocked ? 1 << (d + HIT_MASK_BLOCK_SHIFT) : 1 << d) | boxTag;
  if (!blocked) {
    w[b + P_STATE_FLAGS] = (w[b + P_STATE_FLAGS] as number) | StateFlag.HitConfirmed;
  }

  addSurge(w, b, mulQ(fromInt(dmg), SURGE_ON_DEAL));
  addSurge(w, db, mulQ(fromInt(dmg), SURGE_ON_TAKE));

  if (armored) {
    // Armor zjada ogłuszenie i knockback; obrażenia i Rend przechodzą.
    w[db + P_ARMOR] = ((w[db + P_ARMOR] as number) - 1) | 0;
    return;
  }

  const a = w[b + P_ADAPT_A] as number;
  const aKb = envA(aco, mo, a, 0, MoveEnvBit.Knockback);
  // Knockback z contentu jest w u/SEKUNDĘ, jak walk/dash/jumpVel (physics.ts,
  // nagłówek). Bez `perFrame` 5M wypychał przeciwnika o 26 u — pół areny
  // z jednego mediuma — a launcher wysyłał go pod sufit na sto klatek.
  let kbx = perFrame(mulQ(hitboxField(hb, HB_KB_X), aKb));
  const kby = perFrame(mulQ(hitboxField(hb, HB_KB_Y), aKb));

  if (blocked) {
    w[db + P_STUN] = hitboxField(hb, HB_BLOCKSTUN);
    w[db + P_STUN_KIND] = StunKind.Block;
    if ((w[db + P_STATE] as number) !== PlayerState.Blockstun) setState(w, db, PlayerState.Blockstun);
    w[db + P_VEL_X] = facing * mulQ(kbx, BLOCK_PUSHBACK);
    return;
  }

  let stun = hitboxField(hb, HB_HITSTUN);

  // Wallsplat na counterze (GDD §8.2, 5H): fraktura segmentu może tę własność
  // odebrać — patrz `FractureFxBit.LoseWallsplat`.
  const props = moveField(mo, MV_PROPERTIES);
  if (
    (props & MovePropBit.WallsplatOnCounter) !== 0 &&
    (stunKind === StunKind.Counter || stunKind === StunKind.Punish) &&
    (w[db + P_WALL_DIST] as number) < WALLSPLAT_RANGE &&
    (fractureFxMask(w, b, aco) & FractureFxBit.LoseWallsplat) === 0
  ) {
    stun = (stun + WALLSPLAT_STUN) | 0;
    kbx = 0;
  }

  w[db + P_STUN] = stun;
  w[db + P_STUN_KIND] = stunKind;
  w[db + P_ARMOR] = 0;
  w[db + P_BLOCK_KIND] = BlockKind.None;
  setState(w, db, PlayerState.Hitstun);
  w[db + P_VEL_X] = facing * kbx;

  if (kby < 0) {
    // Launcher — fraktura segmentu źródłowego potrafi tę własność odebrać.
    const lost = (fractureFxMask(w, b, aco) & FractureFxBit.LoseLauncher) !== 0;
    if (!lost || ((w[db + P_STATE_FLAGS] as number) & StateFlag.Airborne) !== 0) {
      w[db + P_VEL_Y] = kby;
      w[db + P_STATE_FLAGS] = (w[db + P_STATE_FLAGS] as number) | StateFlag.Airborne;
    }
  }
  if (((w[db + P_STATE_FLAGS] as number) & StateFlag.Airborne) !== 0) {
    w[db + P_JUGGLE] = ((w[db + P_JUGGLE] as number) + 1) | 0;
  }

  // EXCISION (GDD §7): nie ma osobnego inputu-hasła — to zwykły `H` z bliska,
  // gdy przeciwnik jest już rozmontowany. Warunki liczy round.ts.
  if (
    (w[b + P_EXCISION_READY] as number) !== 0 &&
    (moveField(mo, MV_BUTTONS) & InputBit.H) !== 0 &&
    absQ(((w[b + P_POS_X] as number) - (w[db + P_POS_X] as number)) | 0) < EXCISION_RANGE
  ) {
    w[db + P_VIT] = 0;
    triggerExcision(w, p);
  }
}

// ---------------------------------------------------------------------------
// Combo, whiff, krok klatkowy
// ---------------------------------------------------------------------------

/**
 * Combo kończy się, gdy przeciwnik przestaje być ogłuszony. Liczniki są
 * własnością ATAKUJĄCEGO, ale warunek zerowania czyta stan OBROŃCY — dlatego
 * jest to osobny przebieg przed wykrywaniem trafień, a nie efekt uboczny FSM.
 */
function updateCombos(w: Int32Array): void {
  for (let p = 0; p < MAX_PLAYERS; p++) {
    const b = playerBase(p);
    const db = playerBase(foe(p));
    const st = w[db + P_STATE] as number;
    const inCombo =
      st === PlayerState.Hitstun ||
      st === PlayerState.Knockdown ||
      ((w[db + P_HITSTOP] as number) > 0 &&
        (w[db + P_STUN_KIND] as number) !== StunKind.None &&
        (w[db + P_STUN_KIND] as number) !== StunKind.Block);

    if (inCombo) continue;
    if ((w[b + P_COMBO_HITS] as number) !== 0) {
      w[b + P_COMBO_HITS] = 0;
      w[b + P_COMBO_DMG] = 0;
      w[b + P_COMBO_SCALE] = ONE;
      w[b + P_PRORATION] = ONE;
    }
    if (((w[db + P_STATE_FLAGS] as number) & StateFlag.Airborne) === 0) w[db + P_JUGGLE] = 0;
  }
}

/**
 * Whiff: ruch z klatkami aktywnymi wszedł w recovery, nie trafiwszy w nic.
 * +2 SURGE (GDD §4.4) — nagroda za ryzyko, nie za skuteczność.
 */
function whiffSurge(w: Int32Array, p: number): void {
  const b = playerBase(p);
  if ((w[b + P_STATE] as number) !== PlayerState.Attack) return;
  const idx = w[b + P_MOVE_ID] as number;
  if (idx < 0 || !contentLoaded()) return;
  if ((w[b + P_HIT_MASK] as number) !== 0) return;
  const mo = moveRecord(charOffOf(w, p), idx);
  const active = moveField(mo, MV_ACTIVE);
  if (active <= 0) return;
  if ((w[b + P_MOVE_FRAME] as number) !== moveStartup(w, b, mo) + active) return;
  addSurge(w, b, fromInt(SURGE_ON_WHIFF));
}

/**
 * Jedna klatka rozstrzygania walki. Wołane po fizyce i lądowaniach — dopiero
 * wtedy pozycje pudełek są ostateczne.
 */
export function combatTick(w: Int32Array): void {
  updateCombos(w);

  for (let p = 0; p < MAX_PLAYERS; p++) detect(w, p);
  for (let p = 0; p < MAX_PLAYERS; p++) apply(w, p);
  for (let p = 0; p < MAX_PLAYERS; p++) whiffSurge(w, p);

  // Znacznik potwierdzonego trafienia dotyczy TRWAJĄCEGO ruchu. Gracz, którego
  // ta sama klatka wybiła z ataku (trade), nie ma czego cancelować. Bez tego
  // przebiegu flaga zostaje temu, kogo `apply` obsłużył jako drugiego — czyli
  // wynik zależy od indeksu gracza, a nie od reguły gry.
  for (let p = 0; p < MAX_PLAYERS; p++) {
    const b = playerBase(p);
    if ((w[b + P_STATE] as number) !== PlayerState.Attack) {
      w[b + P_STATE_FLAGS] = (w[b + P_STATE_FLAGS] as number) & ~StateFlag.HitConfirmed;
    }
  }
}

/** Czy segment `seg` gracza `p` jest sfrakturowany — pomocnik dla testów/UI. */
export function segmentFractured(w: Int32Array, p: number, seg: number): boolean {
  if (seg < 0 || seg >= MAX_SEGMENTS) return false;
  return ((w[playerBase(p) + P_SEG_FLAGS + seg] as number) & SegmentFlag.Fractured) !== 0;
}

export { HIT_MASK_TARGETS, HIT_MASK_BOX_SHIFT };
