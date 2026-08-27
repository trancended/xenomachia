// Tablice odwzorowań „nazwa w JSON → liczba w buforze".
//
// Wszystko, co w pliku źródłowym jest łańcuchem znaków, musi mieć tu stały,
// jawny numer. Kolejność jest kontraktem tak samo jak kolejność pól: dopisujemy
// WYŁĄCZNIE na końcu.
//
// Część tych tablic ma odpowiednik w `packages/proto` (bitmaski) — wtedy
// importujemy stałe stamtąd i nie duplikujemy wartości. Część (paleta, rodzaje
// hazardów) nie ma odpowiednika w kontrakcie i jest zdefiniowana tutaj — patrz
// raport wątku, sekcja „braki kontraktu".

import {
  AirOptionBit,
  CancelBit,
  EnvStatBit,
  FractureFxBit,
  InputBit,
  InvulnKind,
  MaterialId,
  MotionId,
  MoveAttrBit,
  MoveEnvBit,
  MovePropBit,
  StanceId,
} from '@xeno/proto';

/** Motion input w zapisie numpadowym → MotionId z kontraktu. */
export const MOTION_BY_NAME: Readonly<Record<string, number>> = {
  none: MotionId.None,
  '236': MotionId.QcF,
  '214': MotionId.QcB,
  '623': MotionId.Dp,
  '41236': MotionId.HcF,
  '63214': MotionId.HcB,
  '236236': MotionId.DoubleQcF,
  '214214': MotionId.DoubleQcB,
  '[4]6': MotionId.ChargeB,
  '[2]8': MotionId.ChargeD,
};

/**
 * Przyciski wchodzące do `MV_BUTTONS`. WYŁĄCZNIE przyciski.
 *
 * Kierunek command normala (`6H`, `2H`, `4M`) idzie osobnym polem `MV_DIRECTION`
 * — patrz `DIRECTION_BY_NAME` niżej. Poprzednia wersja tego pliku kodowała
 * przedrostek kierunkowy bitami `InputBit.Right/Left`, co mieszało „przycisk"
 * z „kierunkiem"; kontrakt dostał 2026-08-13 osobne pole i to jest jedyna
 * poprawna droga.
 */
export const BUTTON_BY_NAME: Readonly<Record<string, number>> = {
  L: InputBit.L,
  M: InputBit.M,
  H: InputBit.H,
  R: InputBit.R,
  Grab: InputBit.Grab,
  Brace: InputBit.Brace,
};

/**
 * Kierunek wymagany do wywołania ruchu (`MV_DIRECTION`), notacja numpad
 * WZGLĘDEM FACINGU — dokładnie ta sama, którą zwraca `toNumpad()` z input.ts.
 *
 *     7 8 9        8 = góra
 *     4 5 6        6 = przód, 4 = tył, 5 = neutral/dowolny
 *     1 2 3        2 = dół, 3 = dół-przód, 1 = dół-tył
 *
 * W pliku źródłowym zapisujemy CYFRĄ (`"direction": "6"`), bo tak wygląda
 * movelist każdej bijatyki i tak czyta to sim. Aliasy słowne są dopuszczone
 * dla czytelności plików pisanych ręcznie.
 */
export const DIRECTION_BY_NAME: Readonly<Record<string, number>> = {
  '1': 1,
  '2': 2,
  '3': 3,
  '4': 4,
  '5': 5,
  '6': 6,
  '7': 7,
  '8': 8,
  '9': 9,
  neutral: 5,
  fwd: 6,
  back: 4,
  down: 2,
  up: 8,
  downFwd: 3,
  downBack: 1,
};

/** Kierunek domyślny, gdy ruch go nie podaje: 5 = neutral/dowolny. */
export const DIRECTION_NEUTRAL = 5;

export const STANCE_BY_NAME: Readonly<Record<string, number>> = {
  ground: StanceId.Ground,
  air: StanceId.Air,
  crouch: StanceId.Crouch,
  any: StanceId.Any,
};

export const ATTRIBUTE_BY_NAME: Readonly<Record<string, number>> = {
  high: MoveAttrBit.High,
  low: MoveAttrBit.Low,
  overhead: MoveAttrBit.Overhead,
  unblockable: MoveAttrBit.Unblockable,
  pierceBrace: MoveAttrBit.PierceBrace,
  projectile: MoveAttrBit.Projectile,
  command_grab: MoveAttrBit.CommandGrab,
};

export const PROPERTY_BY_NAME: Readonly<Record<string, number>> = {
  launcher: MovePropBit.Launcher,
  wallsplatOnCounter: MovePropBit.WallsplatOnCounter,
  armor: MovePropBit.Armor,
  invuln: MovePropBit.Invuln,
  advance: MovePropBit.Advance,
  install: MovePropBit.Install,
};

export const CANCEL_BY_NAME: Readonly<Record<string, number>> = {
  normal: CancelBit.Normal,
  special: CancelBit.Special,
  surge: CancelBit.Surge,
  dash: CancelBit.Dash,
  jump: CancelBit.Jump,
};

export const AIR_OPTION_BY_NAME: Readonly<Record<string, number>> = {
  none: 0,
  doubleJump: AirOptionBit.DoubleJump,
  airDash: AirOptionBit.AirDash,
  glide: AirOptionBit.Glide,
  hover: AirOptionBit.Hover,
};

export const MATERIAL_BY_NAME: Readonly<Record<string, number>> = {
  chitin: MaterialId.Chitin,
  crystal: MaterialId.Crystal,
  gas: MaterialId.Gas,
  swarm: MaterialId.Swarm,
  mycelium: MaterialId.Mycelium,
  parasite: MaterialId.Parasite,
};

/**
 * Efekty fraktury (GDD §4.2). `walkSpeed-20` jest osobnym przypadkiem: nie ma
 * bitu, tylko wartość liczbową w `SG_WALK_PENALTY`.
 */
export const FRACTURE_FX_BY_NAME: Readonly<Record<string, number>> = {
  loseArmor: FractureFxBit.LoseArmor,
  loseBrace: FractureFxBit.LoseBrace,
  loseLauncher: FractureFxBit.LoseLauncher,
  loseWallsplat: FractureFxBit.LoseWallsplat,
  backdashNoInvuln: FractureFxBit.BackdashNoInvuln,
};

/**
 * Rodzaj nietykalności w oknie `invuln` ruchu (`MV_INVULN_KIND`, bitmaska
 * `InvulnKind` z layout.ts — to ta sama maska, którą symulacja trzyma w
 * `P_INVULN`, więc odczyt jest porównaniem bitów, nie tłumaczeniem).
 *
 * `parry` z GDD §8.2 („Blade Guard i3–14 parry") to w danych `strike` —
 * parry jest zachowaniem symulacji (sukces → free 6H), nie osobnym rodzajem
 * nietykalności. Rozróżnia je własność `invuln` + brak hitboxa, nie maska.
 */
export const INVULN_KIND_BY_NAME: Readonly<Record<string, number>> = {
  strike: InvulnKind.Strike,
  throw: InvulnKind.Throw,
  low: InvulnKind.Low,
  high: InvulnKind.High,
  full: InvulnKind.Full,
};

/**
 * `envSensitive` PER RUCH (`MV_ENV_SENSITIVE`, bitmaska `MoveEnvBit`).
 * To jest odpowiedź kontraktu z 2026-08-13 na zapis `move:5H.range`, który
 * wcześniej degradował się do maski per postać.
 */
export const MOVE_ENV_BY_NAME: Readonly<Record<string, number>> = {
  range: MoveEnvBit.Range,
  damage: MoveEnvBit.Damage,
  invuln: MoveEnvBit.InvulnFrames,
  invulnFrames: MoveEnvBit.InvulnFrames,
  startup: MoveEnvBit.Startup,
  advance: MoveEnvBit.Advance,
  knockback: MoveEnvBit.Knockback,
};

/**
 * `envSensitive` PER POSTAĆ (`CH_ENV_SENSITIVE`) — statystyki globalne: chód,
 * dash, skok, przyspieszenie w powietrzu, liczba trafień armoru (GDD §5.2).
 *
 * Zapis `move:5H.range` NIE jest już tutaj obsługiwany: od 2026-08-13 kontrakt
 * ma maskę per ruch, a trzymanie tej samej informacji w dwóch miejscach robi
 * dwa źródła prawdy o jednym fakcie. Walidator odrzuca `move:` z komunikatem,
 * gdzie to przenieść.
 */
export const ENV_STAT_BY_NAME: Readonly<Record<string, number>> = {
  walkSpeed: EnvStatBit.WalkSpeed,
  dashSpeed: EnvStatBit.DashSpeed,
  jumpVel: EnvStatBit.JumpVel,
  airAccel: EnvStatBit.AirAccel,
  armorHits: EnvStatBit.ArmorHits,
  range: EnvStatBit.Range,
  invuln: EnvStatBit.InvulnFrames,
  invulnFrames: EnvStatBit.InvulnFrames,
  airDamage: EnvStatBit.AirDamage,
  glideDuration: EnvStatBit.GlideDuration,
};

/** `walls` areny → AR_WALLS. */
export const WALLS_BY_NAME: Readonly<Record<string, number>> = {
  hard: 0,
  ringout: 1,
  mixed: 2,
};

/**
 * Paleta areny — czyta WYŁĄCZNIE render (AR_VISUAL_PALETTE). Kontrakt nie ma
 * dla niej wyliczenia, więc tablica żyje tutaj i nie wchodzi do contentHashSim.
 */
export const PALETTE_BY_NAME: Readonly<Record<string, number>> = {
  null: 0,
  magma: 1,
  canopy: 2,
  prism: 3,
  trench: 4,
  terminator: 5,
  spore: 6,
  brood: 7,
};

/** Rodzaje hazardów (HZ_KIND). Też bez odpowiednika w kontrakcie. */
export const HAZARD_BY_NAME: Readonly<Record<string, number>> = {
  none: 0,
  magmaBurst: 1,
  ringoutDown: 2,
  windGust: 3,
  gapFloor: 4,
  reflectFloor: 5,
  thermalShift: 6,
  sporeCloud: 7,
  organicFloor: 8,
};

/** Odczyt tablicy z `noUncheckedIndexedAccess` bez rozlewania `undefined`. */
export function lookup(table: Readonly<Record<string, number>>, key: string): number | undefined {
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}
