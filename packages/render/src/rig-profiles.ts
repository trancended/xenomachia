// Poza spoczynkowa i punkty zaczepienia kości — dane, których KONTRAKT NIE MA.
//
// ZGŁOSZENIE DO KONTRAKTU (packages/proto/src/content-buffer.ts):
// `BONE_RECORD_SIZE` ma sześć słów: PARENT, LEN, W0, W1, SEGMENT i jedno
// rezerwowe. Brakuje dwóch rzeczy, bez których rig nie ma kształtu:
//
//   1. BN_REST_ANGLE — kąt spoczynkowy kości (lokalny, Q12).
//   2. BN_ATTACH     — punkt zaczepienia na rodzicu (0 = nasada, 1 = koniec, Q16.16).
//
// Dowód, że to brak, a nie moja pomyłka: w `content/characters/*.json` ruchy
// podają dla kości nietkniętych wartość `0` jako „spoczynek" (`molt` zeruje
// `abd_a`, `abd_b`, `wing_case`; `apex_predator` zeruje `skull`). Gdyby te kąty
// były bezwzględnymi kątami lokalnymi, spoczynek znaczyłby „każda kość
// równoległa do rodzica", czyli postać jako pionowy patyk. Kąty z contentu są
// więc DELTAMI od pozy spoczynkowej — i tak je tu czytamy (`contentTrack()`
// w stance.ts). Do czasu dopisania pól rest/attach do kontraktu poza
// spoczynkowa mieszka tutaj.
//
// Kąty poniżej są ŚWIATOWE (łatwiej je autorować niż lokalne): 0 = w przód
// (+X, kierunek patrzenia), 1024 = w dół, 2048 = w tył, 3072 = w górę.
// Konwersja na lokalne (takich wymaga `computeBones`) dzieje się w `buildExtras()`
// przez odjęcie kąta światowego rodzica.

import { wrapAngle } from './math.ts';

/**
 * Rola kości w sylwetce. Ścieżki lokomocji (stance.ts) są pisane na ROLACH,
 * nie na nazwach — dzięki temu jedna definicja chodu obsługuje mantisa
 * z ostrzami i bydlaka z pięściami.
 */
export type BoneRole =
  | 'root'
  | 'pelvis'
  | 'torso'
  | 'plate'
  | 'tail_a'
  | 'tail_b'
  | 'neck'
  | 'skull'
  | 'r_arm_a'
  | 'r_arm_b'
  | 'r_arm_c'
  | 'l_arm_a'
  | 'l_arm_b'
  | 'l_arm_c'
  | 'r_leg_a'
  | 'r_leg_b'
  | 'l_leg_a'
  | 'l_leg_b';

export type BoneProfile = {
  /** kąt spoczynkowy w przestrzeni ŚWIATA postaci, Q12 */
  world: number;
  /** punkt zaczepienia na rodzicu: 0 = nasada, 1 = koniec */
  attach: number;
  role?: BoneRole;
};

export type RigProfile = {
  /** nazwa kości z contentu → profil */
  bones: Record<string, BoneProfile>;
};

/**
 * TZAR-EKH — modliszka. Ostrza uniesione w „modlitwie", odwłok w tył,
 * nogi cyfrograde (kolano zgięte do tyłu). Sylwetka ma być rozpoznawalna
 * z odległości i po samym konturze (05-RENDER §9).
 */
export const PROFILE_TZAR_EKH: RigProfile = {
  bones: {
    root: { world: 3072, attach: 0, role: 'root' },
    pelvis: { world: 3072, attach: 0, role: 'pelvis' },
    thorax: { world: 3260, attach: 1.0, role: 'torso' },
    wing_case: { world: 2980, attach: 0.18, role: 'plate' },
    abd_a: { world: 2280, attach: 0.05, role: 'tail_a' },
    abd_b: { world: 1980, attach: 1.0, role: 'tail_b' },
    neck: { world: 3330, attach: 1.0, role: 'neck' },
    skull: { world: 3620, attach: 1.0, role: 'skull' },
    r_upper: { world: 3400, attach: 0.86, role: 'r_arm_a' },
    r_fore: { world: 2900, attach: 1.0, role: 'r_arm_b' },
    r_blade: { world: 3120, attach: 1.0, role: 'r_arm_c' },
    l_upper: { world: 3330, attach: 0.84, role: 'l_arm_a' },
    l_fore: { world: 2960, attach: 1.0, role: 'l_arm_b' },
    l_blade: { world: 3060, attach: 1.0, role: 'l_arm_c' },
    r_thigh: { world: 1320, attach: 0.05, role: 'r_leg_a' },
    r_shin: { world: 880, attach: 1.0, role: 'r_leg_b' },
    l_thigh: { world: 1390, attach: 0.05, role: 'l_leg_a' },
    l_shin: { world: 850, attach: 1.0, role: 'l_leg_b' },
  },
};

/**
 * VOR'KAL — bydlak w pancerzu. Niższy, szerszy, pięści w gardzie.
 * Kontrast sylwetek z TZAR-EKHEM jest tu celowy: to jedyna rzecz, która
 * w bijatyce działa szybciej niż pasek życia.
 */
export const PROFILE_VOR_KAL: RigProfile = {
  bones: {
    root: { world: 3072, attach: 0, role: 'root' },
    pelvis: { world: 3072, attach: 0, role: 'pelvis' },
    torso: { world: 3230, attach: 1.0, role: 'torso' },
    carapace_plate: { world: 2960, attach: 0.22, role: 'plate' },
    neck: { world: 3330, attach: 1.0, role: 'neck' },
    skull: { world: 3480, attach: 1.0, role: 'skull' },
    r_upper: { world: 800, attach: 0.86, role: 'r_arm_a' },
    r_fore: { world: 3750, attach: 1.0, role: 'r_arm_b' },
    r_fist: { world: 3900, attach: 1.0, role: 'r_arm_c' },
    l_upper: { world: 860, attach: 0.84, role: 'l_arm_a' },
    l_fore: { world: 3700, attach: 1.0, role: 'l_arm_b' },
    l_fist: { world: 3850, attach: 1.0, role: 'l_arm_c' },
    r_thigh: { world: 1160, attach: 0.05, role: 'r_leg_a' },
    r_shin: { world: 930, attach: 1.0, role: 'r_leg_b' },
    l_thigh: { world: 1240, attach: 0.05, role: 'l_leg_a' },
    l_shin: { world: 890, attach: 1.0, role: 'l_leg_b' },
  },
};

/** charId z contentu → profil. TZAR-EKH = 2, VOR'KAL = 0. */
export const PROFILES: Record<number, RigProfile> = {
  0: PROFILE_VOR_KAL,
  2: PROFILE_TZAR_EKH,
};

/**
 * Profil awaryjny dla postaci, której nikt jeszcze nie zapozował: wszystkie
 * kości w górę, zaczepione na końcu rodzica. Wygląda jak patyk, ale NIE wysypuje
 * harnessu — a patyk jest widoczną informacją „brak profilu", nie cichym błędem.
 */
export function fallbackProfile(boneNames: readonly string[]): RigProfile {
  const bones: Record<string, BoneProfile> = {};
  for (const n of boneNames) bones[n] = { world: 3072, attach: 1 };
  return { bones };
}

export type RestAngles = {
  /** kąty LOKALNE w Q12, indeksowane numerem kości */
  local: number[];
  /** punkty zaczepienia, indeksowane numerem kości */
  attach: number[];
  /** nazwa kości → kąt lokalny (wejście do ścieżek pisanych deltami) */
  byName: Record<string, number>;
  /** rola → indeks kości; role nieobecne w postaci nie mają wpisu */
  roleToBone: Partial<Record<BoneRole, string>>;
};

/**
 * Kąty światowe → lokalne. Kość dziedziczy kierunek rodzica, więc lokalny kąt
 * spoczynkowy to różnica kątów światowych. Root nie ma rodzica, jego lokalny
 * kąt JEST światowym.
 */
export function restFromProfile(
  profile: RigProfile,
  boneNames: readonly string[],
  parents: Int32Array,
): RestAngles {
  const n = boneNames.length;
  const world = new Array<number>(n).fill(3072);
  const attach = new Array<number>(n).fill(1);
  const roleToBone: Partial<Record<BoneRole, string>> = {};

  for (let i = 0; i < n; i++) {
    const name = boneNames[i] ?? '';
    const p = profile.bones[name];
    if (p === undefined) continue;
    world[i] = wrapAngle(p.world);
    attach[i] = p.attach;
    if (p.role !== undefined) roleToBone[p.role] = name;
  }

  const local = new Array<number>(n).fill(0);
  const byName: Record<string, number> = {};
  for (let i = 0; i < n; i++) {
    const par = parents[i] ?? -1;
    const w = world[i] ?? 3072;
    local[i] = par < 0 ? w : wrapAngle(w - (world[par] ?? 0));
    byName[boneNames[i] ?? ''] = local[i] ?? 0;
  }

  return { local, attach, byName, roleToBone };
}
