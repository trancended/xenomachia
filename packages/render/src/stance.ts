// Ścieżki lokomocji + most z poz contentu.
//
// Content ma pozy TYLKO dla ruchów (`poses` w JSON-ie postaci pokrywa 15/15
// ruchów TZAR-EKHA i 16/16 VOR'KALA). Nie ma w nim idle'a, chodu, kucnięcia,
// skoku, hitstunu ani knockdownu — a bez nich postać stoi w miejscu jak manekin
// i połowa stanów FSM nie ma czym się pokazać. Te ścieżki mieszkają więc tutaj,
// dopóki kontrakt contentu nie dostanie sekcji poz stanów (zgłoszenie
// w docs/status/T2-render.md).
//
// Ścieżki są pisane na ROLACH kości (rig-profiles.ts), nie na nazwach — jedna
// definicja chodu obsługuje modliszkę z ostrzami i bydlaka z pięściami.
//
// Kąty to DELTY względem pozy spoczynkowej, w Q12 (4096 = pełny obrót, więc
// 100 ≈ 8.8°). Autorowi łatwiej myśleć „podnieś ostrze o 30°" niż „ustaw kość
// na 3340", a delta jest odporna na zmianę pozy spoczynkowej.

import { PlayerState } from '@xeno/proto';
import type { PoseKeySrc } from './rig.ts';
import type { EaseKind } from './math.ts';
import type { BoneRole, RestAngles } from './rig-profiles.ts';
import { wrapAngle } from './math.ts';

type RoleKey = {
  f: number;
  ease?: EaseKind;
  /** delty kątów per rola kości */
  d: Partial<Record<BoneRole, number>>;
  /** przesunięcie roota w jednostkach świata (+x w przód, +y w dół) */
  rx?: number;
  ry?: number;
};

/** Ścieżki zapętlające się zamiast zatrzymywać na ostatnim kluczu. */
export const LOOPING_TRACKS = new Set(['idle', 'walk_fwd', 'walk_back']);

const TRACKS: Record<string, RoleKey[]> = {
  // --- lokomocja ------------------------------------------------------------
  // Oddech: sinusoida o niskiej amplitudzie (05-RENDER §3). Postać stojąca
  // bez ruchu wygląda na zawieszoną grę, nawet gdy symulacja chodzi.
  idle: [
    { f: 0, d: {} },
    {
      f: 44,
      ease: 'ease',
      d: { torso: -26, skull: 20, r_arm_a: 54, l_arm_a: 44, tail_a: 36, r_arm_c: -62, l_arm_c: -50 },
      ry: -0.03,
    },
    { f: 90, ease: 'ease', d: {} },
  ],

  walk_fwd: [
    { f: 0, d: { r_leg_a: -330, r_leg_b: 210, l_leg_a: 300, l_leg_b: -140, r_arm_a: 130, l_arm_a: -140, torso: 50 }, ry: -0.04 },
    { f: 8, ease: 'ease', d: { r_leg_a: -60, r_leg_b: 40, l_leg_a: 60, l_leg_b: -30, r_arm_a: 35, l_arm_a: -45, torso: 28 }, ry: 0.05 },
    { f: 16, ease: 'ease', d: { r_leg_a: 300, r_leg_b: -140, l_leg_a: -330, l_leg_b: 210, r_arm_a: -140, l_arm_a: 130, torso: 50 }, ry: -0.04 },
    { f: 24, ease: 'ease', d: { r_leg_a: 60, r_leg_b: -30, l_leg_a: -60, l_leg_b: 40, r_arm_a: -45, l_arm_a: 35, torso: 28 }, ry: 0.05 },
    { f: 32, ease: 'ease', d: { r_leg_a: -330, r_leg_b: 210, l_leg_a: 300, l_leg_b: -140, r_arm_a: 130, l_arm_a: -140, torso: 50 }, ry: -0.04 },
  ],

  walk_back: [
    { f: 0, d: { r_leg_a: 240, r_leg_b: -120, l_leg_a: -260, l_leg_b: 170, r_arm_a: -110, l_arm_a: 100, torso: -66 } },
    { f: 10, ease: 'ease', d: { r_leg_a: 40, r_leg_b: -20, l_leg_a: -40, l_leg_b: 30, torso: -46 }, ry: 0.04 },
    { f: 20, ease: 'ease', d: { r_leg_a: -260, r_leg_b: 170, l_leg_a: 240, l_leg_b: -120, r_arm_a: 100, l_arm_a: -110, torso: -66 } },
    { f: 30, ease: 'ease', d: { r_leg_a: -40, r_leg_b: 30, l_leg_a: 40, l_leg_b: -20, torso: -46 }, ry: 0.04 },
    { f: 40, ease: 'ease', d: { r_leg_a: 240, r_leg_b: -120, l_leg_a: -260, l_leg_b: 170, r_arm_a: -110, l_arm_a: 100, torso: -66 } },
  ],

  crouch: [
    { f: 0, d: {} },
    {
      f: 5,
      ease: 'ease',
      d: { r_leg_a: 430, r_leg_b: -820, l_leg_a: 460, l_leg_b: -850, torso: 180, skull: -110, tail_a: -130, r_arm_a: 120, l_arm_a: 110 },
      ry: 0.9,
    },
  ],

  prejump: [
    { f: 0, d: {} },
    { f: 3, ease: 'snap', d: { r_leg_a: 520, r_leg_b: -980, l_leg_a: 540, l_leg_b: -1000, torso: 230, r_arm_a: 250, l_arm_a: 240 }, ry: 1.05 },
  ],

  air: [
    {
      f: 0,
      d: { r_leg_a: 300, r_leg_b: -560, l_leg_a: -180, l_leg_b: -320, r_arm_a: -400, l_arm_a: -370, r_arm_c: -240, l_arm_c: -220, torso: -55, tail_a: 110 },
    },
    {
      f: 18,
      ease: 'ease',
      d: { r_leg_a: 180, r_leg_b: -420, l_leg_a: -300, l_leg_b: -180, r_arm_a: -500, l_arm_a: -290, r_arm_c: -150, l_arm_c: -310, torso: 38, tail_a: 55 },
    },
  ],

  landing: [
    { f: 0, d: { r_leg_a: 470, r_leg_b: -900, l_leg_a: 490, l_leg_b: -920, torso: 210, r_arm_a: 190, l_arm_a: 180 }, ry: 0.95 },
    { f: 7, ease: 'ease', d: {} },
  ],

  dash: [
    { f: 0, d: { torso: 250, skull: -170, r_arm_a: 300, l_arm_a: -260, r_leg_a: -400, l_leg_a: 360, r_leg_b: 250, l_leg_b: -190, tail_a: -200 }, ry: 0.24 },
    { f: 8, ease: 'ease', d: { torso: 290, skull: -190, r_arm_a: -170, l_arm_a: 230, r_leg_a: 400, l_leg_a: -380, r_leg_b: -210, l_leg_b: 270, tail_a: -250 }, ry: 0.19 },
    { f: 16, ease: 'ease', d: { torso: 190, skull: -130, r_leg_a: -190, l_leg_a: 170 }, ry: 0.1 },
  ],

  backdash: [
    { f: 0, d: { torso: -290, skull: 150, r_arm_a: -250, l_arm_a: -230, r_leg_a: 290, l_leg_a: 250, r_leg_b: -400, l_leg_b: -360, tail_a: 250 }, ry: -0.32 },
    { f: 14, ease: 'ease', d: { torso: -110, skull: 55, r_leg_a: 75, l_leg_a: 55 } },
  ],

  // Brace (GDD §3): garda w górę, ciężar na tylnej nodze. Ta poza musi być
  // czytelna JEDNYM spojrzeniem — od niej zależy, czy przeciwnik wie, że blok stoi.
  brace: [
    { f: 0, d: {} },
    {
      f: 3,
      ease: 'snap',
      d: { r_arm_a: -340, l_arm_a: -320, r_arm_c: 600, l_arm_c: 640, torso: 150, skull: -85, r_leg_a: 250, l_leg_a: 230, r_leg_b: -390, l_leg_b: -370 },
      ry: 0.4,
    },
  ],

  hitstun: [
    { f: 0, d: {} },
    {
      f: 3,
      ease: 'snap',
      d: { torso: -410, skull: 370, r_arm_a: 500, l_arm_a: 460, r_arm_c: -400, l_arm_c: -360, tail_a: 290, r_leg_a: 210, l_leg_a: -170 },
      rx: -0.2,
      ry: 0.1,
    },
    { f: 16, ease: 'ease', d: { torso: -150, skull: 130, r_arm_a: 190, l_arm_a: 170 } },
  ],

  knockdown: [
    {
      f: 0,
      d: { torso: -880, skull: 490, tail_a: 680, r_leg_a: -590, l_leg_a: -510, r_leg_b: 390, l_leg_b: 350, r_arm_a: 690, l_arm_a: 650 },
      ry: 1.85,
    },
    {
      f: 30,
      ease: 'ease',
      d: { torso: -940, skull: 530, tail_a: 720, r_leg_a: -630, l_leg_a: -550, r_leg_b: 420, l_leg_b: 380, r_arm_a: 750, l_arm_a: 690 },
      ry: 1.95,
    },
  ],

  dead: [
    {
      f: 0,
      d: { torso: -980, skull: 590, tail_a: 800, r_leg_a: -670, l_leg_a: -590, r_arm_a: 800, l_arm_a: 760, r_arm_c: -590, l_arm_c: -550 },
      ry: 2.05,
    },
  ],
};

/** PlayerState → nazwa ścieżki. `Attack` jest nadpisywany ścieżką ruchu. */
export const STATE_TRACKS: Record<number, string> = {
  [PlayerState.Idle]: 'idle',
  [PlayerState.WalkFwd]: 'walk_fwd',
  [PlayerState.WalkBack]: 'walk_back',
  [PlayerState.Crouch]: 'crouch',
  [PlayerState.PreJump]: 'prejump',
  [PlayerState.Airborne]: 'air',
  [PlayerState.Landing]: 'landing',
  [PlayerState.DashFwd]: 'dash',
  [PlayerState.Backdash]: 'backdash',
  [PlayerState.Attack]: 'idle',
  [PlayerState.Blockstun]: 'brace',
  [PlayerState.Hitstun]: 'hitstun',
  [PlayerState.Knockdown]: 'knockdown',
  [PlayerState.Wakeup]: 'landing',
  [PlayerState.Brace]: 'brace',
  [PlayerState.Grabbed]: 'hitstun',
  [PlayerState.Grabbing]: 'brace',
  [PlayerState.Dead]: 'dead',
};

/**
 * Rozwinięcie ścieżek rolowych do poz na konkretnych nazwach kości.
 *
 * Klucz z pustym `d` musi ZERUJĄCO wracać do spoczynku, a nie „trzymać
 * poprzednią wartość" — kompilator ścieżki (rig.ts) wypełnia braki poprzednim
 * kluczem, więc każdy klucz dostaje jawnie wszystkie kości, których ścieżka
 * kiedykolwiek dotyka.
 */
export function buildStanceTracks(rest: RestAngles): Record<string, PoseKeySrc[]> {
  const out: Record<string, PoseKeySrc[]> = {};

  for (const [name, keys] of Object.entries(TRACKS)) {
    // kości dotknięte przez CAŁĄ ścieżkę — po nazwach, bo tylko one istnieją
    const touched = new Set<string>();
    for (const k of keys) {
      for (const role of Object.keys(k.d) as BoneRole[]) {
        const bone = rest.roleToBone[role];
        if (bone !== undefined) touched.add(bone);
      }
    }

    out[name] = keys.map((k) => {
      const angles: Record<string, number> = {};
      for (const bone of touched) angles[bone] = rest.byName[bone] ?? 0;
      for (const [role, delta] of Object.entries(k.d) as [BoneRole, number][]) {
        const bone = rest.roleToBone[role];
        if (bone === undefined) continue;
        angles[bone] = wrapAngle((rest.byName[bone] ?? 0) + delta);
      }
      const key: PoseKeySrc = { f: k.f, angles };
      if (k.ease !== undefined) key.ease = k.ease;
      if (k.rx !== undefined) key.rx = k.rx;
      if (k.ry !== undefined) key.ry = k.ry;
      return key;
    });
  }

  return out;
}

// ---------------------------------------------------------------------------
// Most z contentu
// ---------------------------------------------------------------------------

/**
 * Kształt `PoseTrackData` z `packages/content`. Powtórzony strukturalnie, a nie
 * zaimportowany, bo render NIE zależy od kompilatora contentu — dostaje bufor
 * i metadane, nie pakiet (01-ARCHITEKTURA §2).
 */
export type ContentPoseTrack = {
  name: string;
  keys: { f: number; ease: EaseKind; angles: [number, number][] }[];
};

/**
 * Pozy ruchów z contentu → pozy rigu.
 *
 * Kąt z contentu jest traktowany jako DELTA od pozy spoczynkowej. Uzasadnienie
 * w nagłówku rig-profiles.ts: ruchy zerują kości, których nie animują, więc
 * `0` znaczy tam „spoczynek", a nie „równolegle do rodzica".
 */
export function contentTracks(
  tracks: readonly ContentPoseTrack[],
  boneNames: readonly string[],
  rest: RestAngles,
): Record<string, PoseKeySrc[]> {
  const out: Record<string, PoseKeySrc[]> = {};
  for (const t of tracks) {
    const touched = new Set<number>();
    for (const k of t.keys) for (const [bi] of k.angles) touched.add(bi);

    out[t.name] = t.keys.map((k) => {
      const angles: Record<string, number> = {};
      for (const bi of touched) {
        const bone = boneNames[bi];
        if (bone !== undefined) angles[bone] = rest.byName[bone] ?? 0;
      }
      for (const [bi, delta] of k.angles) {
        const bone = boneNames[bi];
        if (bone === undefined) continue;
        angles[bone] = wrapAngle((rest.byName[bone] ?? 0) + delta);
      }
      return { f: k.f, ease: k.ease, angles };
    });
  }
  return out;
}
