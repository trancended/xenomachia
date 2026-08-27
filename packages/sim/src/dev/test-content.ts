// ZAŚLEPKA — bufor contentu produkowany przez `sim` na własne potrzeby.
//
// Wątek `content` (T5) nie oddał jeszcze `compile()`, a bez bufora symulacja
// nie ma frame data i nie da się jej uruchomić ani przetestować. Ten plik
// produkuje bufor w DOKŁADNIE tym samym formacie, który opisuje kontrakt
// `proto/content-buffer.ts` — gdy `@xeno/content` zacznie eksportować
// `buildDefault()`, ten plik zostaje wyłącznie jako fixture testowy.
//
// NIE jest częścią gorącej ścieżki: alokuje, używa liczb zmiennoprzecinkowych
// przy zapisie danych źródłowych i zaokrągla je JEDNĄ funkcją (`toQ`, obcięcie
// w stronę zera — ta sama reguła co `content/src/fixed.ts`).
//
// Dane liczbowe pochodzą z GDD §8.2 (karta TZAR-EKH), §8 (wektory natywne),
// §9 (areny) i §3.2 (konwencje frame data).

import {
  CONTENT_MAGIC,
  C_MAGIC,
  C_VERSION,
  C_HASH_SIM,
  C_HASH_ALL,
  C_CHAR_COUNT,
  C_ARENA_COUNT,
  C_CHAR_TABLE,
  C_ARENA_TABLE,
  CONTENT_HEADER_SIZE,
  CH_ID,
  CH_VIT,
  CH_WALK,
  CH_DASH,
  CH_DEFENSE,
  CH_JUMP_VEL,
  CH_AIR_OPTIONS,
  CH_NATIVE_G,
  CH_NATIVE_RHO,
  CH_NATIVE_LAMBDA,
  CH_NATIVE_T,
  CH_TOL_G,
  CH_TOL_RHO,
  CH_TOL_LAMBDA,
  CH_TOL_T,
  CH_SEG_COUNT,
  CH_MOVE_COUNT,
  CH_BONE_COUNT,
  CH_SEG_OFF,
  CH_MOVE_TABLE_OFF,
  CH_BONE_OFF,
  CH_ENV_SENSITIVE,
  CH_MATERIAL,
  CH_PUSH_W,
  CH_PUSH_H,
  CHAR_RECORD_SIZE,
  SG_INTEGRITY_MAX,
  SG_FLAGS,
  SG_FRACTURE_FX,
  SG_WALK_PENALTY,
  SEGMENT_RECORD_SIZE,
  MV_STARTUP,
  MV_ACTIVE,
  MV_RECOVERY,
  MV_ON_BLOCK,
  MV_ON_HIT,
  MV_DAMAGE,
  MV_REND,
  MV_PRORATION,
  MV_ATTRIBUTES,
  MV_PROPERTIES,
  MV_SOURCE_SEG,
  MV_SURGE_COST,
  MV_HITBOX_COUNT,
  MV_HURT_GROUP_COUNT,
  MV_CANCEL_ON_HIT,
  MV_CANCEL_ON_BLOCK,
  MV_MOTION,
  MV_BUTTONS,
  MV_STANCE,
  MV_REQ_FRACTURE,
  MV_HITBOX_OFF,
  MV_HURT_OFF,
  MV_POSE_TRACK,
  MV_DIRECTION,
  MOVE_RECORD_SIZE,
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
  HITBOX_RECORD_SIZE,
  HG_FRAME_START,
  HG_FRAME_END,
  HG_COUNT,
  HURT_GROUP_HEADER,
  HX_X,
  HX_Y,
  HX_W,
  HX_H,
  HX_SEGMENT,
  HURTBOX_RECORD_SIZE,
  AR_ID,
  AR_ENV_G,
  AR_ENV_RHO,
  AR_ENV_LAMBDA,
  AR_ENV_T,
  AR_FORCE_ADAPT_ONE,
  AR_WIDTH,
  AR_CEILING,
  AR_WALLS,
  AR_HAZARD_COUNT,
  AR_HAZARD_OFF,
  AR_VISUAL_SEED,
  ARENA_RECORD_SIZE,
  AirOptionBit,
  EnvStatBit,
  MaterialId,
  FractureFxBit,
  MoveAttrBit,
  MovePropBit,
  CancelBit,
  MotionId,
  StanceId,
  InputBit,
  fnv1a,
} from '@xeno/proto';

// ---------------------------------------------------------------------------
// Zaokrąglenie — JEDNA funkcja na cały plik (docs/04-CONTENT.md §3)
// ---------------------------------------------------------------------------

const Q_ONE_F = 65536;

/** float → Q16.16, obcięcie W STRONĘ ZERA. */
function toQ(v: number): number {
  const x = v * Q_ONE_F;
  return (x < 0 ? -Math.floor(-x) : Math.floor(x)) | 0;
}

// ---------------------------------------------------------------------------
// Definicje źródłowe (odpowiednik plików JSON z packages/content)
// ---------------------------------------------------------------------------

type HitboxSrc = {
  f: [number, number];
  x: number;
  y: number;
  w: number;
  h: number;
  hitstun: number;
  blockstun: number;
  kbx: number;
  kby: number;
  hitstop: number;
  rend?: number;
};

type HurtGroupSrc = {
  f: [number, number];
  boxes: { x: number; y: number; w: number; h: number; seg: number }[];
};

type MoveSrc = {
  name: string;
  startup: number;
  active: number;
  recovery: number;
  onBlock: number;
  onHit: number;
  damage: number;
  rend: number;
  proration: number;
  attrs?: number;
  props?: number;
  seg: number;
  surge?: number;
  cancelHit?: number;
  cancelBlock?: number;
  motion?: number;
  buttons: number;
  /** Kierunek numpad WZGLĘDEM facing (MV_DIRECTION). Brak = 5 (dowolny). */
  dir?: number;
  stance: number;
  reqFracture?: number;
  hitboxes: HitboxSrc[];
  hurt?: HurtGroupSrc[];
};

type SegmentSrc = { integrity: number; flags?: number; fx?: number; walkPenalty?: number };

type CharSrc = {
  id: number;
  vit: number;
  walk: number;
  dash: number;
  defense: number;
  jumpVel: number;
  air: number;
  native: [number, number, number, number];
  tol: [number, number, number, number];
  envSensitive: number;
  material: number;
  pushW: number;
  pushH: number;
  segments: SegmentSrc[];
  moves: MoveSrc[];
};

type ArenaSrc = {
  id: number;
  env: [number, number, number, number];
  forceAdaptOne: number;
  width: number;
  ceiling: number;
  walls: number;
};

const L = InputBit.L;
const M = InputBit.M;
const H = InputBit.H;
const R = InputBit.R;
const GRAB = InputBit.Grab;

/**
 * Kierunki w notacji numpad względem facing — pole `MV_DIRECTION`.
 * Wcześniej normale kierunkowe kodowaliśmy bitem `InputBit.Right` w `MV_BUTTONS`;
 * kontrakt z 2026-08-13 rozdzielił te dwie osie i tak jest poprawnie.
 */
const DIR_ANY = 5;
const DIR_FWD = 6;

const CANCEL_CHAIN = CancelBit.Normal | CancelBit.Special | CancelBit.Surge;

/** Skrót: hitbox pojedynczy o zadanych parametrach. */
function hb(
  start: number,
  active: number,
  x: number,
  y: number,
  w: number,
  h: number,
  hitstun: number,
  blockstun: number,
  kbx: number,
  kby: number,
  hitstop: number,
  rend = 0,
): HitboxSrc {
  return {
    f: [start, start + active - 1],
    x,
    y,
    w,
    h,
    hitstun,
    blockstun,
    kbx,
    kby,
    hitstop,
    rend,
  };
}

// TZAR-EKH — GDD §8.2. Modliszkowaty apeks z Ruk: najdłuższe normale, najniższe VIT.
const TZAR_EKH: CharSrc = {
  id: 0,
  vit: 900,
  walk: 3.4,
  dash: 6.1,
  defense: 1.06,
  jumpVel: 14.2,
  air: AirOptionBit.DoubleJump,
  native: [1.1, 0.9, 0.6, 0.7],
  tol: [0.9, 1.2, 1.4, 1.0],
  envSensitive: EnvStatBit.DashSpeed | EnvStatBit.Range | EnvStatBit.InvulnFrames,
  material: MaterialId.Chitin,
  pushW: 1.3,
  pushH: 3.9,
  // 0 R.Kosa · 1 L.Kosa · 2 Odwłok · 3 Nogi · 4 Głowogruź
  segments: [
    { integrity: 90, fx: FractureFxBit.LoseArmor },
    { integrity: 90, fx: FractureFxBit.LoseArmor },
    { integrity: 90, fx: 0 },
    { integrity: 90, fx: FractureFxBit.BackdashNoInvuln, walkPenalty: 0.2 },
    { integrity: 90, fx: FractureFxBit.LoseBrace },
  ],
  moves: [
    {
      name: '5L Jab',
      startup: 5,
      active: 2,
      recovery: 9,
      onBlock: 2,
      onHit: 5,
      damage: 28,
      rend: 0,
      proration: 0.9,
      attrs: MoveAttrBit.High,
      seg: 0,
      cancelHit: CANCEL_CHAIN,
      cancelBlock: CancelBit.Normal | CancelBit.Special,
      buttons: L,
      stance: StanceId.Ground,
      hitboxes: [hb(5, 2, 0.5, -3.0, 1.5, 0.5, 15, 12, 2.4, 0, 5)],
    },
    {
      name: '5M Slice',
      startup: 9,
      active: 3,
      recovery: 17,
      onBlock: -3,
      onHit: 3,
      damage: 55,
      rend: 4,
      proration: 0.8,
      attrs: MoveAttrBit.High,
      seg: 0,
      cancelHit: CancelBit.Special | CancelBit.Surge,
      cancelBlock: CancelBit.Special,
      buttons: M,
      stance: StanceId.Ground,
      hitboxes: [hb(9, 3, 0.8, -2.8, 2.2, 0.6, 20, 16, 3.2, 0, 7, 4)],
    },
    {
      name: '5H Cleave',
      startup: 15,
      active: 4,
      recovery: 26,
      onBlock: -9,
      onHit: 4,
      damage: 88,
      rend: 12,
      proration: 0.75,
      attrs: MoveAttrBit.High,
      props: MovePropBit.WallsplatOnCounter,
      seg: 0,
      cancelHit: CancelBit.Special | CancelBit.Surge,
      cancelBlock: CancelBit.Surge,
      buttons: H,
      stance: StanceId.Ground,
      hitboxes: [hb(15, 4, 1.1, -2.6, 3.0, 0.8, 25, 20, 4.4, -0.6, 9, 12)],
      hurt: [
        {
          f: [12, 20],
          boxes: [
            { x: -0.4, y: -3.9, w: 1.4, h: 3.9, seg: 2 },
            { x: 1.0, y: -3.0, w: 2.2, h: 0.9, seg: 0 },
          ],
        },
      ],
    },
    {
      name: '5R Scythe Sweep',
      startup: 13,
      active: 5,
      recovery: 24,
      onBlock: -7,
      onHit: 2,
      damage: 40,
      rend: 28,
      proration: 0.85,
      attrs: MoveAttrBit.Low,
      seg: 1,
      cancelHit: CancelBit.Special | CancelBit.Surge,
      buttons: R,
      stance: StanceId.Ground,
      hitboxes: [hb(13, 5, 1.0, -0.9, 2.8, 0.9, 22, 21, 3.0, 0, 8, 28)],
    },
    {
      name: '2L Low Jab',
      startup: 5,
      active: 2,
      recovery: 10,
      onBlock: 1,
      onHit: 4,
      damage: 24,
      rend: 0,
      proration: 0.9,
      attrs: MoveAttrBit.Low,
      seg: 3,
      cancelHit: CANCEL_CHAIN,
      cancelBlock: CancelBit.Normal | CancelBit.Special,
      buttons: L,
      stance: StanceId.Crouch,
      hitboxes: [hb(5, 2, 0.5, -0.7, 1.4, 0.7, 14, 11, 2.0, 0, 5)],
    },
    {
      name: '2M Shin Cut',
      startup: 11,
      active: 3,
      recovery: 19,
      onBlock: -5,
      onHit: 2,
      damage: 50,
      rend: 8,
      proration: 0.8,
      attrs: MoveAttrBit.Low,
      seg: 3,
      cancelHit: CancelBit.Normal | CancelBit.Special | CancelBit.Surge,
      cancelBlock: CancelBit.Special,
      buttons: M,
      stance: StanceId.Crouch,
      hitboxes: [hb(11, 3, 0.8, -0.8, 2.0, 0.8, 19, 15, 2.6, 0, 7, 8)],
    },
    {
      name: '2H Reap',
      startup: 17,
      active: 3,
      recovery: 30,
      onBlock: -14,
      onHit: 8,
      damage: 80,
      rend: 6,
      proration: 0.7,
      attrs: MoveAttrBit.Low,
      props: MovePropBit.Launcher,
      seg: 3,
      cancelHit: CancelBit.Special | CancelBit.Surge | CancelBit.Jump,
      buttons: H,
      stance: StanceId.Crouch,
      hitboxes: [hb(17, 3, 0.9, -2.0, 2.2, 2.0, 30, 18, 1.6, -9.5, 10, 6)],
    },
    {
      name: '6H Impale',
      startup: 20,
      active: 2,
      recovery: 28,
      onBlock: -6,
      onHit: 6,
      damage: 95,
      rend: 34,
      proration: 0.75,
      attrs: MoveAttrBit.High | MoveAttrBit.PierceBrace,
      seg: 0,
      cancelHit: CancelBit.Surge,
      buttons: H,
      dir: DIR_FWD,
      stance: StanceId.Ground,
      hitboxes: [hb(20, 2, 1.4, -2.7, 3.4, 0.6, 26, 21, 5.0, 0, 10, 34)],
    },
    {
      name: '236M Mantis Lunge',
      startup: 16,
      active: 3,
      recovery: 20,
      onBlock: 1,
      onHit: 6,
      damage: 70,
      rend: 10,
      proration: 0.8,
      attrs: MoveAttrBit.High,
      props: MovePropBit.Advance,
      seg: 1,
      motion: MotionId.QcF,
      cancelHit: CancelBit.Surge,
      cancelBlock: CancelBit.Surge,
      buttons: M,
      stance: StanceId.Ground,
      hitboxes: [hb(16, 3, 1.2, -2.4, 2.6, 1.0, 24, 22, 3.6, 0, 9, 10)],
    },
    {
      name: '214M Blade Guard',
      startup: 3,
      active: 12,
      recovery: 22,
      onBlock: 0,
      onHit: 0,
      damage: 0,
      rend: 0,
      proration: 1.0,
      props: MovePropBit.Invuln,
      seg: 1,
      motion: MotionId.QcB,
      buttons: M,
      stance: StanceId.Ground,
      hitboxes: [],
    },
    {
      name: '623H Chitin Snap',
      startup: 6,
      active: 6,
      recovery: 34,
      onBlock: -22,
      onHit: 10,
      damage: 90,
      rend: 0,
      proration: 0.75,
      attrs: MoveAttrBit.High,
      props: MovePropBit.Invuln | MovePropBit.Launcher,
      seg: 0,
      motion: MotionId.Dp,
      cancelHit: CancelBit.Surge,
      buttons: H,
      stance: StanceId.Ground,
      hitboxes: [hb(6, 6, 0.7, -3.4, 1.8, 2.6, 34, 20, 2.2, -11.0, 11)],
    },
    {
      name: '214L Silent Step',
      startup: 0,
      active: 0,
      recovery: 18,
      onBlock: 0,
      onHit: 0,
      damage: 0,
      rend: 0,
      proration: 1.0,
      props: MovePropBit.Invuln,
      seg: 3,
      motion: MotionId.QcB,
      buttons: L,
      stance: StanceId.Ground,
      hitboxes: [],
    },
    {
      name: '236236 Thousand Cuts',
      startup: 8,
      active: 4,
      recovery: 30,
      onBlock: -18,
      onHit: 12,
      damage: 210,
      rend: 60,
      proration: 0.9,
      attrs: MoveAttrBit.High,
      seg: 0,
      surge: 100,
      motion: MotionId.DoubleQcF,
      buttons: L | M,
      stance: StanceId.Ground,
      hitboxes: [hb(8, 4, 1.0, -3.0, 3.2, 2.4, 32, 24, 4.0, -2.0, 14, 60)],
    },
    {
      name: '236236 Apex Predator',
      startup: 12,
      active: 0,
      recovery: 26,
      onBlock: 0,
      onHit: 0,
      damage: 0,
      rend: 0,
      proration: 1.0,
      props: MovePropBit.Install,
      seg: 2,
      surge: 300,
      motion: MotionId.DoubleQcF,
      buttons: H | R,
      stance: StanceId.Ground,
      hitboxes: [],
    },
    {
      name: '214214 Sever: Molt',
      startup: 5,
      active: 0,
      recovery: 24,
      onBlock: 0,
      onHit: 0,
      damage: 0,
      rend: 0,
      proration: 1.0,
      seg: 2,
      motion: MotionId.DoubleQcB,
      reqFracture: 1,
      buttons: R,
      stance: StanceId.Ground,
      hitboxes: [],
    },
    {
      name: 'j.M',
      startup: 8,
      active: 4,
      recovery: 14,
      onBlock: 0,
      onHit: 0,
      damage: 48,
      rend: 4,
      proration: 0.8,
      attrs: MoveAttrBit.Overhead,
      seg: 1,
      cancelHit: CancelBit.Special | CancelBit.Surge,
      buttons: M,
      stance: StanceId.Air,
      hitboxes: [hb(8, 4, 0.7, -2.2, 2.0, 1.2, 20, 16, 2.4, 1.2, 7, 4)],
    },
    {
      name: 'j.H',
      startup: 12,
      active: 4,
      recovery: 18,
      onBlock: 0,
      onHit: 0,
      damage: 78,
      rend: 8,
      proration: 0.75,
      attrs: MoveAttrBit.Overhead,
      seg: 0,
      cancelHit: CancelBit.Special | CancelBit.Surge,
      buttons: H,
      stance: StanceId.Air,
      hitboxes: [hb(12, 4, 1.0, -2.0, 2.6, 1.4, 24, 19, 3.0, 2.0, 9, 8)],
    },
  ],
};

// VOR'KAL — GDD §8: grappler/heavy z Khaal-9. Ograniczona moveliste (zaślepka).
const VOR_KAL: CharSrc = {
  id: 1,
  vit: 1150,
  walk: 2.6,
  dash: 4.6,
  defense: 0.94,
  jumpVel: 12.0,
  air: 0,
  native: [2.4, 1.1, 0.5, 1.6],
  tol: [1.0, 1.4, 1.2, 1.2],
  envSensitive: EnvStatBit.ArmorHits | EnvStatBit.WalkSpeed,
  material: MaterialId.Chitin,
  pushW: 1.8,
  pushH: 4.2,
  // 0 Ramiona · 1 Tors · 2 Nogi · 3 Głowa
  segments: [
    { integrity: 120, fx: FractureFxBit.LoseArmor },
    { integrity: 120, fx: 0 },
    { integrity: 120, fx: FractureFxBit.BackdashNoInvuln, walkPenalty: 0.2 },
    { integrity: 120, fx: FractureFxBit.LoseBrace },
  ],
  moves: [
    {
      name: '5L',
      startup: 7,
      active: 2,
      recovery: 11,
      onBlock: 0,
      onHit: 3,
      damage: 30,
      rend: 0,
      proration: 0.9,
      attrs: MoveAttrBit.High,
      seg: 0,
      cancelHit: CANCEL_CHAIN,
      buttons: L,
      stance: StanceId.Ground,
      hitboxes: [hb(7, 2, 0.6, -3.2, 1.4, 0.7, 15, 12, 2.2, 0, 6)],
    },
    {
      name: '5M',
      startup: 12,
      active: 3,
      recovery: 20,
      onBlock: -5,
      onHit: 2,
      damage: 60,
      rend: 6,
      proration: 0.8,
      attrs: MoveAttrBit.High,
      props: MovePropBit.Armor,
      seg: 0,
      cancelHit: CancelBit.Special | CancelBit.Surge,
      buttons: M,
      stance: StanceId.Ground,
      hitboxes: [hb(12, 3, 0.9, -2.9, 2.0, 1.0, 20, 15, 3.0, 0, 8, 6)],
    },
    {
      name: '5H',
      startup: 18,
      active: 4,
      recovery: 30,
      onBlock: -12,
      onHit: 6,
      damage: 100,
      rend: 14,
      proration: 0.75,
      attrs: MoveAttrBit.High,
      props: MovePropBit.Armor | MovePropBit.WallsplatOnCounter,
      seg: 0,
      cancelHit: CancelBit.Surge,
      buttons: H,
      stance: StanceId.Ground,
      hitboxes: [hb(18, 4, 1.0, -2.6, 2.4, 1.4, 28, 22, 5.0, -1.0, 11, 14)],
    },
    {
      name: '2M',
      startup: 12,
      active: 3,
      recovery: 21,
      onBlock: -6,
      onHit: 1,
      damage: 55,
      rend: 8,
      proration: 0.8,
      attrs: MoveAttrBit.Low,
      seg: 2,
      cancelHit: CancelBit.Special | CancelBit.Surge,
      buttons: M,
      stance: StanceId.Crouch,
      hitboxes: [hb(12, 3, 0.8, -0.8, 1.9, 0.8, 18, 14, 2.4, 0, 7, 8)],
    },
    {
      name: '5R Slam',
      startup: 16,
      active: 6,
      recovery: 28,
      onBlock: -9,
      onHit: 4,
      damage: 45,
      rend: 30,
      proration: 0.85,
      attrs: MoveAttrBit.High,
      seg: 0,
      cancelHit: CancelBit.Surge,
      buttons: R,
      stance: StanceId.Ground,
      hitboxes: [hb(16, 6, 0.9, -2.2, 2.2, 2.2, 24, 20, 3.4, 0, 9, 30)],
    },
    {
      name: '41236 Grab (command)',
      startup: 9,
      active: 2,
      recovery: 38,
      onBlock: 0,
      onHit: 0,
      damage: 110,
      rend: 20,
      proration: 0.65,
      attrs: MoveAttrBit.CommandGrab | MoveAttrBit.Unblockable,
      seg: 0,
      motion: MotionId.HcF,
      buttons: GRAB,
      stance: StanceId.Ground,
      hitboxes: [hb(9, 2, 0.6, -3.4, 1.8, 3.4, 40, 0, 1.0, -6.0, 14, 20)],
    },
    {
      name: '236H Quake',
      startup: 20,
      active: 4,
      recovery: 30,
      onBlock: -8,
      onHit: 8,
      damage: 85,
      rend: 12,
      proration: 0.75,
      attrs: MoveAttrBit.Low,
      props: MovePropBit.Armor,
      seg: 2,
      motion: MotionId.QcF,
      cancelHit: CancelBit.Surge,
      buttons: H,
      stance: StanceId.Ground,
      hitboxes: [hb(20, 4, 1.2, -0.8, 3.0, 0.8, 26, 20, 3.0, -3.0, 11, 12)],
    },
    {
      name: 'j.H',
      startup: 11,
      active: 4,
      recovery: 20,
      onBlock: 0,
      onHit: 0,
      damage: 80,
      rend: 8,
      proration: 0.75,
      attrs: MoveAttrBit.Overhead,
      seg: 0,
      buttons: H,
      stance: StanceId.Air,
      hitboxes: [hb(11, 4, 0.9, -2.0, 2.2, 1.6, 22, 18, 2.8, 2.0, 9, 8)],
    },
  ],
};

// Areny — GDD §9. Null Chamber jest ZAWSZE indeksem 0 (arena domyślna headless).
const ARENAS: ArenaSrc[] = [
  { id: 0, env: [1.0, 1.0, 1.0, 1.0], forceAdaptOne: 1, width: 64, ceiling: 40, walls: 0 },
  { id: 1, env: [2.4, 1.1, 0.5, 1.6], forceAdaptOne: 0, width: 64, ceiling: 40, walls: 0 },
  { id: 2, env: [0.4, 1.8, 0.7, 0.9], forceAdaptOne: 0, width: 72, ceiling: 48, walls: 0 },
  { id: 3, env: [1.3, 3.2, 0.9, 0.5], forceAdaptOne: 0, width: 60, ceiling: 36, walls: 0 },
];

const CHARS: CharSrc[] = [TZAR_EKH, VOR_KAL];

// ---------------------------------------------------------------------------
// Kompilacja do bufora
// ---------------------------------------------------------------------------

function writeMove(w: number[], m: MoveSrc): number {
  const moveOff = w.length;
  for (let i = 0; i < MOVE_RECORD_SIZE; i++) w.push(0);

  const hitboxOff = w.length;
  for (let i = 0; i < m.hitboxes.length; i++) {
    const h = m.hitboxes[i] as HitboxSrc;
    const base = w.length;
    for (let k = 0; k < HITBOX_RECORD_SIZE; k++) w.push(0);
    w[base + HB_FRAME_START] = h.f[0];
    w[base + HB_FRAME_END] = h.f[1];
    w[base + HB_X] = toQ(h.x);
    w[base + HB_Y] = toQ(h.y);
    w[base + HB_W] = toQ(h.w);
    w[base + HB_H] = toQ(h.h);
    w[base + HB_HITSTUN] = h.hitstun;
    w[base + HB_BLOCKSTUN] = h.blockstun;
    w[base + HB_KB_X] = toQ(h.kbx);
    w[base + HB_KB_Y] = toQ(h.kby);
    w[base + HB_HITSTOP] = h.hitstop;
    w[base + HB_REND] = h.rend ?? 0;
  }

  const hurtOff = w.length;
  const groups = m.hurt ?? [];
  for (let g = 0; g < groups.length; g++) {
    const grp = groups[g] as HurtGroupSrc;
    const base = w.length;
    for (let k = 0; k < HURT_GROUP_HEADER; k++) w.push(0);
    w[base + HG_FRAME_START] = grp.f[0];
    w[base + HG_FRAME_END] = grp.f[1];
    w[base + HG_COUNT] = grp.boxes.length;
    for (let b = 0; b < grp.boxes.length; b++) {
      const box = grp.boxes[b] as { x: number; y: number; w: number; h: number; seg: number };
      const bb = w.length;
      for (let k = 0; k < HURTBOX_RECORD_SIZE; k++) w.push(0);
      w[bb + HX_X] = toQ(box.x);
      w[bb + HX_Y] = toQ(box.y);
      w[bb + HX_W] = toQ(box.w);
      w[bb + HX_H] = toQ(box.h);
      w[bb + HX_SEGMENT] = box.seg;
    }
  }

  w[moveOff + MV_STARTUP] = m.startup;
  w[moveOff + MV_ACTIVE] = m.active;
  w[moveOff + MV_RECOVERY] = m.recovery;
  w[moveOff + MV_ON_BLOCK] = m.onBlock;
  w[moveOff + MV_ON_HIT] = m.onHit;
  w[moveOff + MV_DAMAGE] = m.damage;
  w[moveOff + MV_REND] = m.rend;
  w[moveOff + MV_PRORATION] = toQ(m.proration);
  w[moveOff + MV_ATTRIBUTES] = m.attrs ?? 0;
  w[moveOff + MV_PROPERTIES] = m.props ?? 0;
  w[moveOff + MV_SOURCE_SEG] = m.seg;
  w[moveOff + MV_SURGE_COST] = m.surge ?? 0;
  w[moveOff + MV_HITBOX_COUNT] = m.hitboxes.length;
  w[moveOff + MV_HURT_GROUP_COUNT] = groups.length;
  w[moveOff + MV_CANCEL_ON_HIT] = m.cancelHit ?? 0;
  w[moveOff + MV_CANCEL_ON_BLOCK] = m.cancelBlock ?? 0;
  w[moveOff + MV_MOTION] = m.motion ?? MotionId.None;
  w[moveOff + MV_BUTTONS] = m.buttons;
  w[moveOff + MV_STANCE] = m.stance;
  w[moveOff + MV_DIRECTION] = m.dir ?? DIR_ANY;
  w[moveOff + MV_REQ_FRACTURE] = m.reqFracture ?? 0;
  w[moveOff + MV_HITBOX_OFF] = hitboxOff;
  w[moveOff + MV_HURT_OFF] = hurtOff;
  w[moveOff + MV_POSE_TRACK] = 0;
  return moveOff;
}

function writeChar(w: number[], c: CharSrc): number {
  const charOff = w.length;
  for (let i = 0; i < CHAR_RECORD_SIZE; i++) w.push(0);

  const segOff = w.length;
  for (let i = 0; i < c.segments.length; i++) {
    const s = c.segments[i] as SegmentSrc;
    const base = w.length;
    for (let k = 0; k < SEGMENT_RECORD_SIZE; k++) w.push(0);
    w[base + SG_INTEGRITY_MAX] = s.integrity;
    w[base + SG_FLAGS] = s.flags ?? 0;
    w[base + SG_FRACTURE_FX] = s.fx ?? 0;
    w[base + SG_WALK_PENALTY] = toQ(s.walkPenalty ?? 0);
  }

  const moveTableOff = w.length;
  for (let i = 0; i < c.moves.length; i++) w.push(0);
  for (let i = 0; i < c.moves.length; i++) {
    w[moveTableOff + i] = writeMove(w, c.moves[i] as MoveSrc);
  }

  const boneOff = w.length; // rig proceduralny należy do wątku render — 0 kości

  w[charOff + CH_ID] = c.id;
  w[charOff + CH_VIT] = c.vit;
  w[charOff + CH_WALK] = toQ(c.walk);
  w[charOff + CH_DASH] = toQ(c.dash);
  w[charOff + CH_DEFENSE] = toQ(c.defense);
  w[charOff + CH_JUMP_VEL] = toQ(c.jumpVel);
  w[charOff + CH_AIR_OPTIONS] = c.air;
  w[charOff + CH_NATIVE_G] = toQ(c.native[0]);
  w[charOff + CH_NATIVE_RHO] = toQ(c.native[1]);
  w[charOff + CH_NATIVE_LAMBDA] = toQ(c.native[2]);
  w[charOff + CH_NATIVE_T] = toQ(c.native[3]);
  w[charOff + CH_TOL_G] = toQ(c.tol[0]);
  w[charOff + CH_TOL_RHO] = toQ(c.tol[1]);
  w[charOff + CH_TOL_LAMBDA] = toQ(c.tol[2]);
  w[charOff + CH_TOL_T] = toQ(c.tol[3]);
  w[charOff + CH_SEG_COUNT] = c.segments.length;
  w[charOff + CH_MOVE_COUNT] = c.moves.length;
  w[charOff + CH_BONE_COUNT] = 0;
  w[charOff + CH_SEG_OFF] = segOff;
  w[charOff + CH_MOVE_TABLE_OFF] = moveTableOff;
  w[charOff + CH_BONE_OFF] = boneOff;
  w[charOff + CH_ENV_SENSITIVE] = c.envSensitive;
  w[charOff + CH_MATERIAL] = c.material;
  w[charOff + CH_PUSH_W] = toQ(c.pushW);
  w[charOff + CH_PUSH_H] = toQ(c.pushH);
  return charOff;
}

function writeArena(w: number[], a: ArenaSrc): number {
  const off = w.length;
  for (let i = 0; i < ARENA_RECORD_SIZE; i++) w.push(0);
  const hazardOff = w.length; // brak hazardów w zaślepce
  w[off + AR_ID] = a.id;
  w[off + AR_ENV_G] = toQ(a.env[0]);
  w[off + AR_ENV_RHO] = toQ(a.env[1]);
  w[off + AR_ENV_LAMBDA] = toQ(a.env[2]);
  w[off + AR_ENV_T] = toQ(a.env[3]);
  w[off + AR_FORCE_ADAPT_ONE] = a.forceAdaptOne;
  w[off + AR_WIDTH] = toQ(a.width);
  w[off + AR_CEILING] = toQ(a.ceiling);
  w[off + AR_WALLS] = a.walls;
  w[off + AR_HAZARD_COUNT] = 0;
  w[off + AR_HAZARD_OFF] = hazardOff;
  w[off + AR_VISUAL_SEED] = 1337 + a.id;
  return off;
}

/**
 * Buduje bufor contentu. Wynik jest zawsze identyczny bit w bit — żadnych
 * `Date.now()`, żadnej kolejności zależnej od `Object.keys()`: iterujemy po
 * tablicach, po indeksach.
 */
export function buildTestContent(): ArrayBuffer {
  const w: number[] = [];
  for (let i = 0; i < CONTENT_HEADER_SIZE; i++) w.push(0);

  const charTable = w.length;
  for (let i = 0; i < CHARS.length; i++) w.push(0);
  const arenaTable = w.length;
  for (let i = 0; i < ARENAS.length; i++) w.push(0);

  for (let i = 0; i < CHARS.length; i++) {
    w[charTable + i] = writeChar(w, CHARS[i] as CharSrc);
  }
  for (let i = 0; i < ARENAS.length; i++) {
    w[arenaTable + i] = writeArena(w, ARENAS[i] as ArenaSrc);
  }

  w[C_MAGIC] = CONTENT_MAGIC;
  w[C_VERSION] = 1;
  w[C_HASH_SIM] = 0;
  w[C_HASH_ALL] = 0;
  w[C_CHAR_COUNT] = CHARS.length;
  w[C_ARENA_COUNT] = ARENAS.length;
  w[C_CHAR_TABLE] = charTable;
  w[C_ARENA_TABLE] = arenaTable;

  const words = Int32Array.from(w);
  const hash = fnv1a(new Uint8Array(words.buffer, words.byteOffset, words.byteLength));
  words[C_HASH_SIM] = hash | 0;
  words[C_HASH_ALL] = hash | 0;
  return words.buffer;
}

/** Identyfikatory z zaślepki — używane przez testy. */
export const TEST_CHAR_TZAR = 0;
export const TEST_CHAR_VORKAL = 1;
export const TEST_ARENA_NULL = 0;
export const TEST_ARENA_SLAG = 1;
export const TEST_ARENA_CANOPY = 2;
