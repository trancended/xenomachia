// Kompilacja JSON → ArrayBuffer. docs/04-CONTENT.md §1, kontrakt układu:
// packages/proto/src/content-buffer.ts.
//
// Kompilacja nie jest optymalizacją, tylko WARUNKIEM DETERMINIZMU: w buforze
// kolejność jest jawna, w obiekcie JS zależy od historii obiektu. Dlatego:
//   * postacie i areny sortujemy po `id` (nie po kolejności plików na dysku),
//   * ścieżki poz sortujemy po nazwie porównaniem kodowym (nie `localeCompare`,
//     który zależy od ustawień systemu),
//   * po niczym innym nie iterujemy „po kluczach".
//
// Wszystkie ułamki idą przez `toQ` z fixed.ts — jedno wspólne zaokrąglenie
// w stronę zera. Dwa różne zaokrąglenia w dwóch miejscach to gotowy desync.
//
// Układ bufora (słowa 32-bit):
//   [0 .. 7]                nagłówek (CONTENT_HEADER_SIZE)
//   [charTable]             offsety rekordów postaci (C_CHAR_COUNT słów)
//   [arenaTable]            offsety rekordów aren (C_ARENA_COUNT słów)
//   per postać:  rekord postaci │ segmenty │ kości │ tablica offsetów ruchów │
//                per ruch: rekord ruchu │ hitboxy │ grupy hurtboxów
//   per arena:   rekord areny │ hazardy

import {
  AR_CEILING,
  AR_ENV_G,
  AR_ENV_LAMBDA,
  AR_ENV_RHO,
  AR_ENV_T,
  AR_FORCE_ADAPT_ONE,
  AR_HAZARD_COUNT,
  AR_HAZARD_OFF,
  AR_ID,
  AR_VISUAL_LAYERS,
  AR_VISUAL_PALETTE,
  AR_VISUAL_SEED,
  AR_WALLS,
  AR_WIDTH,
  ARENA_RECORD_SIZE,
  BN_LEN,
  BN_PARENT,
  BN_SEGMENT,
  BN_W0,
  BN_W1,
  BONE_RECORD_SIZE,
  C_ARENA_COUNT,
  C_ARENA_TABLE,
  C_CHAR_COUNT,
  C_CHAR_TABLE,
  C_HASH_ALL,
  C_HASH_SIM,
  C_MAGIC,
  C_VERSION,
  CH_AIR_OPTIONS,
  CH_BONE_COUNT,
  CH_BONE_OFF,
  CH_DASH,
  CH_DEFENSE,
  CH_ENV_SENSITIVE,
  CH_ID,
  CH_JUMP_VEL,
  CH_MATERIAL,
  CH_MOVE_COUNT,
  CH_MOVE_TABLE_OFF,
  CH_NATIVE_G,
  CH_NATIVE_LAMBDA,
  CH_NATIVE_RHO,
  CH_NATIVE_T,
  CH_PUSH_H,
  CH_PUSH_W,
  CH_SEG_COUNT,
  CH_SEG_OFF,
  CH_TOL_G,
  CH_TOL_LAMBDA,
  CH_TOL_RHO,
  CH_TOL_T,
  CH_VIT,
  CH_WALK,
  CHAR_RECORD_SIZE,
  CONTENT_HEADER_SIZE,
  CONTENT_MAGIC,
  HAZARD_RECORD_SIZE,
  HB_BLOCKSTUN,
  HB_FRAME_END,
  HB_FRAME_START,
  HB_H,
  HB_HITSTOP,
  HB_HITSTUN,
  HB_KB_X,
  HB_KB_Y,
  HB_REND,
  HB_W,
  HB_X,
  HB_Y,
  HG_COUNT,
  HG_FRAME_END,
  HG_FRAME_START,
  HITBOX_RECORD_SIZE,
  HURT_GROUP_HEADER,
  CH_HURTBOX_COUNT,
  CH_HURTBOX_OFF,
  HURTBOX_RECORD_SIZE,
  HX_H,
  HX_SEGMENT,
  HX_W,
  HX_X,
  HX_Y,
  HZ_DAMAGE,
  HZ_KIND,
  HZ_PERIOD,
  HZ_W,
  HZ_X,
  MOVE_RECORD_SIZE,
  MV_ACTIVE,
  MV_ARMOR_END,
  MV_ARMOR_HITS,
  MV_ARMOR_START,
  MV_ATTRIBUTES,
  MV_BUTTONS,
  MV_CANCEL_ON_BLOCK,
  MV_CANCEL_ON_HIT,
  MV_DAMAGE,
  MV_DIRECTION,
  MV_ENV_SENSITIVE,
  MV_HITBOX_COUNT,
  MV_HITBOX_OFF,
  MV_HURT_GROUP_COUNT,
  MV_HURT_OFF,
  MV_INVULN_END,
  MV_INVULN_KIND,
  MV_INVULN_START,
  MV_MOTION,
  MV_ON_BLOCK,
  MV_ON_HIT,
  MV_POSE_TRACK,
  MV_PROPERTIES,
  MV_PRORATION,
  MV_RECOVERY,
  MV_REND,
  MV_REQ_FRACTURE,
  MV_SOURCE_SEG,
  MV_STANCE,
  MV_STARTUP,
  MV_SURGE_COST,
  SEGMENT_RECORD_SIZE,
  SG_FLAGS,
  SG_FRACTURE_FX,
  SG_INTEGRITY_MAX,
  SG_WALK_PENALTY,
  SegmentFlag,
  type PoseKey,
} from '@xeno/proto';

import { toQ, boneToQ } from './fixed.ts';
import {
  AIR_OPTION_BY_NAME,
  ATTRIBUTE_BY_NAME,
  BUTTON_BY_NAME,
  CANCEL_BY_NAME,
  ENV_STAT_BY_NAME,
  FRACTURE_FX_BY_NAME,
  HAZARD_BY_NAME,
  INVULN_KIND_BY_NAME,
  MATERIAL_BY_NAME,
  MOTION_BY_NAME,
  MOVE_ENV_BY_NAME,
  PALETTE_BY_NAME,
  PROPERTY_BY_NAME,
  STANCE_BY_NAME,
  WALLS_BY_NAME,
  lookup,
} from './tables.ts';
import {
  DEFAULT_PUSH_H,
  DEFAULT_PUSH_W,
  normalizeDirection,
  validate,
  type ContentSource,
  type SourceArena,
  type SourceCharacter,
  type SourceMove,
} from './schema.ts';

/** Wersja formatu bufora. Bump = bump `C_VERSION` w kontrakcie. */
export const CONTENT_VERSION = 1;

/** Porównanie kodowe — `localeCompare` zależy od ustawień systemu. */
const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// ---------------------------------------------------------------------------
// Model wynikowy
// ---------------------------------------------------------------------------

export type PoseTrackData = {
  name: string;
  /** Kolejność kluczy z pliku; kąty jako pary [indeks kości, kąt Q12]. */
  keys: { f: number; ease: 'linear' | 'ease' | 'snap'; angles: [number, number][] }[];
};

/** Indeks nazw dla UI i renderu. Symulacja tego NIE dostaje — ona ma bufor. */
export type CharacterMeta = {
  id: number;
  name: string;
  planet: string;
  index: number;
  segments: string[];
  bones: string[];
  moves: { id: string; name: string; poseTrack: number }[];
  poseTracks: PoseTrackData[];
  native: { G: number; rho: number; lambda: number; T: number };
  tolerance: { G: number; rho: number; lambda: number; T: number };
  envSensitive: string[];
};

export type ArenaMeta = {
  id: number;
  name: string;
  planet: string;
  index: number;
  env: { G: number; rho: number; lambda: number; T: number };
  forceAdaptOne: boolean;
};

export type Compiled = {
  buffer: ArrayBuffer;
  words: Int32Array;
  hashSim: number;
  hashAll: number;
  characters: CharacterMeta[];
  arenas: ArenaMeta[];
};

// ---------------------------------------------------------------------------
// FNV-1a
// ---------------------------------------------------------------------------

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

function fnvByte(h: number, b: number): number {
  return Math.imul(h ^ (b & 0xff), FNV_PRIME) >>> 0;
}

function fnvWord(h: number, v: number): number {
  let out = h;
  out = fnvByte(out, v);
  out = fnvByte(out, v >>> 8);
  out = fnvByte(out, v >>> 16);
  out = fnvByte(out, v >>> 24);
  return out;
}

function fnvString(h: number, s: string): number {
  let out = h;
  for (let i = 0; i < s.length; i++) out = fnvWord(out, s.charCodeAt(i));
  return out;
}

/** FNV-1a po słowach bufora z pominięciem wskazanych indeksów. */
function hashWords(words: Int32Array, skip: ReadonlySet<number>): number {
  let h = FNV_OFFSET;
  for (let i = 0; i < words.length; i++) {
    if (skip.has(i)) continue;
    h = fnvWord(h, words[i] ?? 0);
  }
  return h >>> 0;
}

/**
 * Pozy nie są w buforze (kontrakt nie ma na nie sekcji — patrz raport), a mimo
 * to muszą wpływać na `contentHashAll`, bo są częścią contentu. Domykamy je
 * osobno, kanonicznym przejściem: postacie w kolejności bufora, ścieżki po
 * nazwie, klucze po kolejności w pliku, kąty po indeksie kości.
 */
function foldPoses(h: number, chars: readonly CharacterMeta[]): number {
  let out = h;
  for (const c of chars) {
    out = fnvWord(out, c.id);
    for (const t of c.poseTracks) {
      out = fnvString(out, t.name);
      for (const k of t.keys) {
        out = fnvWord(out, k.f);
        out = fnvWord(out, k.ease === 'snap' ? 2 : k.ease === 'ease' ? 1 : 0);
        for (const [bone, angle] of k.angles) {
          out = fnvWord(out, bone);
          out = fnvWord(out, angle);
        }
      }
    }
  }
  return out >>> 0;
}

// ---------------------------------------------------------------------------
// Bufor zapisu
// ---------------------------------------------------------------------------

class WordWriter {
  private readonly w: number[] = [];

  get length(): number {
    return this.w.length;
  }

  /** Rezerwuje `n` słów wyzerowanych i zwraca offset pierwszego. */
  reserve(n: number): number {
    const at = this.w.length;
    for (let i = 0; i < n; i++) this.w.push(0);
    return at;
  }

  set(at: number, value: number): void {
    this.w[at] = value | 0;
  }

  toInt32Array(): Int32Array {
    return Int32Array.from(this.w);
  }
}

// ---------------------------------------------------------------------------
// Kompilacja
// ---------------------------------------------------------------------------

function maskOf(names: readonly string[], table: Readonly<Record<string, number>>, what: string): number {
  let mask = 0;
  for (const n of names) {
    const bit = lookup(table, n);
    if (bit === undefined) throw new Error(`compile: nieznana wartość ${what}: "${n}" (walidator powinien to złapać wcześniej)`);
    mask |= bit;
  }
  return mask;
}

/** Maska per POSTAĆ (`CH_ENV_SENSITIVE`) — wyłącznie statystyki globalne. */
function envSensitiveMask(list: readonly string[]): number {
  let mask = 0;
  for (const e of list) {
    const bit = lookup(ENV_STAT_BY_NAME, e);
    if (bit === undefined) throw new Error(`compile: nieznana statystyka envSensitive: "${e}" (walidator powinien to złapać wcześniej)`);
    mask |= bit;
  }
  return mask;
}

function fractureMask(effects: readonly string[]): { mask: number; walkPenalty: number } {
  let mask = 0;
  let walkPenalty = 0;
  for (const fx of effects) {
    if (fx.startsWith('walkSpeed')) {
      // `walkSpeed-20` → 0.20 (wartość dodatnia = wielkość kary). Kontrakt mówi
      // „0 = brak", więc znak trzymamy w znaczeniu pola, nie w liczbie.
      walkPenalty = toQ(Math.abs(Number(fx.slice('walkSpeed'.length))) / 100);
      continue;
    }
    const bit = lookup(FRACTURE_FX_BY_NAME, fx);
    if (bit === undefined) throw new Error(`compile: nieznany efekt fraktury: "${fx}"`);
    mask |= bit;
  }
  return { mask, walkPenalty };
}

function poseTracksOf(ch: SourceCharacter, boneIndex: ReadonlyMap<string, number>): PoseTrackData[] {
  const names = Object.keys(ch.poses ?? {}).sort(byCodePoint);
  return names.map((name) => {
    const keys: PoseKey[] = ch.poses[name]?.keys ?? [];
    return {
      name,
      keys: keys.map((k) => ({
        f: k.f,
        ease: k.ease ?? 'linear',
        angles: Object.entries(k.angles ?? {})
          .map(([bone, angle]): [number, number] => [boneIndex.get(bone) ?? -1, angle | 0])
          .sort((a, b) => a[0] - b[0]),
      })),
    };
  });
}

function writeMove(
  w: WordWriter,
  m: SourceMove,
  segIndex: ReadonlyMap<string, number>,
  poseIndex: ReadonlyMap<string, number>,
): number {
  const base = w.reserve(MOVE_RECORD_SIZE);

  w.set(base + MV_STARTUP, m.startup);
  w.set(base + MV_ACTIVE, m.active);
  w.set(base + MV_RECOVERY, m.recovery);
  w.set(base + MV_ON_BLOCK, m.onBlock);
  w.set(base + MV_ON_HIT, m.onHit);
  w.set(base + MV_DAMAGE, m.damage);
  w.set(base + MV_REND, m.rend);
  w.set(base + MV_PRORATION, toQ(m.proration));
  w.set(base + MV_ATTRIBUTES, maskOf(m.attribute ?? [], ATTRIBUTE_BY_NAME, 'atrybutu'));
  w.set(base + MV_PROPERTIES, maskOf(m.properties ?? [], PROPERTY_BY_NAME, 'własności'));
  w.set(base + MV_SOURCE_SEG, segIndex.get(m.sourceSegment) ?? -1);
  w.set(base + MV_SURGE_COST, m.surgeCost ?? 0);
  w.set(base + MV_HITBOX_COUNT, m.hitboxes.length);
  w.set(base + MV_HURT_GROUP_COUNT, (m.hurtboxOverrides ?? []).length);
  w.set(base + MV_CANCEL_ON_HIT, maskOf(m.cancels?.onHit ?? [], CANCEL_BY_NAME, 'cancela'));
  w.set(base + MV_CANCEL_ON_BLOCK, maskOf(m.cancels?.onBlock ?? [], CANCEL_BY_NAME, 'cancela'));
  w.set(base + MV_MOTION, lookup(MOTION_BY_NAME, m.input.motion) ?? 0);
  w.set(base + MV_BUTTONS, maskOf(m.input.buttons ?? [], BUTTON_BY_NAME, 'przycisku'));
  // Kierunek NIE idzie w MV_BUTTONS — kontrakt ma na niego własne pole.
  w.set(base + MV_DIRECTION, normalizeDirection(m.input.direction));
  w.set(base + MV_STANCE, lookup(STANCE_BY_NAME, m.input.stance) ?? 0);
  w.set(base + MV_REQ_FRACTURE, m.requiresFracture === true ? 1 : 0);
  w.set(base + MV_POSE_TRACK, poseIndex.get(m.poseTrack) ?? -1);

  // Okna invuln / armor. Klatki idą do bufora TAK, JAK SĄ W PLIKU —
  // 1-indeksowane od startu ruchu (kontrakt: „i1 = pierwsza klatka").
  // Przeliczanie ich tutaj na 0-indeksowanie znaczyłoby, że plik i bufor mówią
  // co innego tą samą liczbą, a to jest dokładnie ta klasa cichego błędu,
  // dla której `MV_INVULN_START = 0` w ogóle może znaczyć „brak".
  if (m.invuln !== undefined) {
    w.set(base + MV_INVULN_START, m.invuln.frames[0]);
    w.set(base + MV_INVULN_END, m.invuln.frames[1]);
    w.set(base + MV_INVULN_KIND, maskOf(m.invuln.kind ?? [], INVULN_KIND_BY_NAME, 'rodzaju nietykalności'));
  }
  if (m.armor !== undefined) {
    w.set(base + MV_ARMOR_HITS, m.armor.hits);
    w.set(base + MV_ARMOR_START, m.armor.frames[0]);
    w.set(base + MV_ARMOR_END, m.armor.frames[1]);
  }
  w.set(base + MV_ENV_SENSITIVE, maskOf(m.envSensitive ?? [], MOVE_ENV_BY_NAME, 'czułości środowiskowej ruchu'));

  // hitboxy tuż za rekordem ruchu
  if (m.hitboxes.length > 0) {
    const off = w.reserve(HITBOX_RECORD_SIZE * m.hitboxes.length);
    w.set(base + MV_HITBOX_OFF, off);
    m.hitboxes.forEach((hb, i) => {
      const at = off + i * HITBOX_RECORD_SIZE;
      w.set(at + HB_FRAME_START, hb.frames[0]);
      w.set(at + HB_FRAME_END, hb.frames[1]);
      w.set(at + HB_X, toQ(hb.x));
      w.set(at + HB_Y, toQ(hb.y));
      w.set(at + HB_W, toQ(hb.w));
      w.set(at + HB_H, toQ(hb.h));
      w.set(at + HB_HITSTUN, hb.hitstun);
      w.set(at + HB_BLOCKSTUN, hb.blockstun);
      w.set(at + HB_KB_X, toQ(hb.knockback.x));
      w.set(at + HB_KB_Y, toQ(hb.knockback.y));
      w.set(at + HB_HITSTOP, hb.hitstop);
      w.set(at + HB_REND, hb.rend ?? 0);
    });
  }

  // grupy nadpisań hurtboxa: [nagłówek][boxy] × liczba grup, jedna za drugą
  const groups = m.hurtboxOverrides ?? [];
  if (groups.length > 0) {
    let firstGroupOff = -1;
    for (const g of groups) {
      const gOff = w.reserve(HURT_GROUP_HEADER + HURTBOX_RECORD_SIZE * g.boxes.length);
      if (firstGroupOff < 0) firstGroupOff = gOff;
      w.set(gOff + HG_FRAME_START, g.frames[0]);
      w.set(gOff + HG_FRAME_END, g.frames[1]);
      w.set(gOff + HG_COUNT, g.boxes.length);
      g.boxes.forEach((hx, i) => {
        const at = gOff + HURT_GROUP_HEADER + i * HURTBOX_RECORD_SIZE;
        w.set(at + HX_X, toQ(hx.x));
        w.set(at + HX_Y, toQ(hx.y));
        w.set(at + HX_W, toQ(hx.w));
        w.set(at + HX_H, toQ(hx.h));
        w.set(at + HX_SEGMENT, segIndex.get(hx.segment) ?? -1);
      });
    }
    w.set(base + MV_HURT_OFF, firstGroupOff);
  }

  return base;
}

function writeCharacter(w: WordWriter, ch: SourceCharacter, index: number, visualWords: number[]): CharacterMeta {
  const base = w.reserve(CHAR_RECORD_SIZE);

  const segIndex = new Map<string, number>();
  ch.segments.forEach((s, i) => segIndex.set(s.id, i));
  const boneIndex = new Map<string, number>();
  ch.bones.forEach((b, i) => boneIndex.set(b.id, i));

  const poseTracks = poseTracksOf(ch, boneIndex);
  const poseIndex = new Map<string, number>();
  poseTracks.forEach((t, i) => poseIndex.set(t.name, i));

  w.set(base + CH_ID, ch.id);
  w.set(base + CH_VIT, ch.stats.vit);
  w.set(base + CH_WALK, toQ(ch.stats.walk));
  w.set(base + CH_DASH, toQ(ch.stats.dash));
  w.set(base + CH_DEFENSE, toQ(ch.stats.defense));
  w.set(base + CH_JUMP_VEL, toQ(ch.stats.jumpVel));
  w.set(base + CH_AIR_OPTIONS, maskOf(ch.stats.airOptions ?? [], AIR_OPTION_BY_NAME, 'opcji powietrznej'));
  w.set(base + CH_NATIVE_G, toQ(ch.native.G));
  w.set(base + CH_NATIVE_RHO, toQ(ch.native.rho));
  w.set(base + CH_NATIVE_LAMBDA, toQ(ch.native.lambda));
  w.set(base + CH_NATIVE_T, toQ(ch.native.T));
  w.set(base + CH_TOL_G, toQ(ch.tolerance.G));
  w.set(base + CH_TOL_RHO, toQ(ch.tolerance.rho));
  w.set(base + CH_TOL_LAMBDA, toQ(ch.tolerance.lambda));
  w.set(base + CH_TOL_T, toQ(ch.tolerance.T));
  w.set(base + CH_SEG_COUNT, ch.segments.length);
  w.set(base + CH_MOVE_COUNT, ch.moves.length);
  w.set(base + CH_BONE_COUNT, ch.bones.length);
  w.set(base + CH_ENV_SENSITIVE, envSensitiveMask(ch.envSensitive ?? []));
  w.set(base + CH_MATERIAL, lookup(MATERIAL_BY_NAME, ch.material ?? 'chitin') ?? 0);
  visualWords.push(base + CH_MATERIAL); // czyta tylko render
  w.set(base + CH_PUSH_W, toQ(ch.stats.pushW ?? DEFAULT_PUSH_W));
  w.set(base + CH_PUSH_H, toQ(ch.stats.pushH ?? DEFAULT_PUSH_H));

  // segmenty
  const segOff = w.reserve(SEGMENT_RECORD_SIZE * ch.segments.length);
  w.set(base + CH_SEG_OFF, segOff);
  ch.segments.forEach((s, i) => {
    const at = segOff + i * SEGMENT_RECORD_SIZE;
    const { mask, walkPenalty } = fractureMask(s.onFracture ?? []);
    w.set(at + SG_INTEGRITY_MAX, s.integrity);
    w.set(at + SG_FLAGS, s.noRegen === true ? SegmentFlag.NoRegen : 0);
    w.set(at + SG_FRACTURE_FX, mask);
    w.set(at + SG_WALK_PENALTY, walkPenalty);
  });

  // kości (czyta render, sim ignoruje — ale są w hashu sim, bo hurtboxy
  // wiszą na segmentach, a nie na kościach: rig nie jest „sekcją visual")
  const boneOff = w.reserve(BONE_RECORD_SIZE * ch.bones.length);
  w.set(base + CH_BONE_OFF, boneOff);
  ch.bones.forEach((b, i) => {
    const at = boneOff + i * BONE_RECORD_SIZE;
    w.set(at + BN_PARENT, b.parent === null ? -1 : (boneIndex.get(b.parent) ?? -1));
    w.set(at + BN_LEN, boneToQ(b.len));
    w.set(at + BN_W0, boneToQ(b.w0));
    w.set(at + BN_W1, boneToQ(b.w1));
    w.set(at + BN_SEGMENT, b.segment === null ? -1 : (segIndex.get(b.segment) ?? -1));
  });

  // DOMYŚLNY zestaw hurtboxów (CH_HURTBOX_OFF/COUNT). Rekord jest ten sam co
  // w nadpisaniach ruchu (`HURTBOX_RECORD_SIZE`), więc symulacja czyta obie
  // listy jedną funkcją — o to chodziło we wpisaniu tego pola do kontraktu.
  // Kolejność z pliku jest zachowana BEZ SORTOWANIA: to ona rozstrzyga, który
  // segment dostaje trafienie, gdy dwa pudełka zachodzą na hitbox.
  const hurtOff = w.reserve(HURTBOX_RECORD_SIZE * ch.hurtboxes.length);
  w.set(base + CH_HURTBOX_OFF, hurtOff);
  w.set(base + CH_HURTBOX_COUNT, ch.hurtboxes.length);
  ch.hurtboxes.forEach((hx, i) => {
    const at = hurtOff + i * HURTBOX_RECORD_SIZE;
    w.set(at + HX_X, toQ(hx.x));
    w.set(at + HX_Y, toQ(hx.y));
    w.set(at + HX_W, toQ(hx.w));
    w.set(at + HX_H, toQ(hx.h));
    w.set(at + HX_SEGMENT, segIndex.get(hx.segment) ?? -1);
  });

  // tablica offsetów ruchów, potem same ruchy
  const moveTableOff = w.reserve(ch.moves.length);
  w.set(base + CH_MOVE_TABLE_OFF, moveTableOff);
  ch.moves.forEach((m, i) => {
    const off = writeMove(w, m, segIndex, poseIndex);
    w.set(moveTableOff + i, off);
  });

  return {
    id: ch.id,
    name: ch.name,
    planet: ch.planet,
    index,
    segments: ch.segments.map((s) => s.id),
    bones: ch.bones.map((b) => b.id),
    moves: ch.moves.map((m) => ({ id: m.id, name: m.name, poseTrack: poseIndex.get(m.poseTrack) ?? -1 })),
    poseTracks,
    native: { ...ch.native },
    tolerance: { ...ch.tolerance },
    envSensitive: [...(ch.envSensitive ?? [])],
  };
}

function writeArena(w: WordWriter, ar: SourceArena, index: number, visualWords: number[]): ArenaMeta {
  const base = w.reserve(ARENA_RECORD_SIZE);

  w.set(base + AR_ID, ar.id);
  w.set(base + AR_ENV_G, toQ(ar.env.G));
  w.set(base + AR_ENV_RHO, toQ(ar.env.rho));
  w.set(base + AR_ENV_LAMBDA, toQ(ar.env.lambda));
  w.set(base + AR_ENV_T, toQ(ar.env.T));
  w.set(base + AR_FORCE_ADAPT_ONE, ar.forceAdaptOne === true ? 1 : 0);
  w.set(base + AR_WIDTH, toQ(ar.width));
  w.set(base + AR_CEILING, toQ(ar.ceiling));
  w.set(base + AR_WALLS, lookup(WALLS_BY_NAME, ar.walls) ?? 0);
  w.set(base + AR_HAZARD_COUNT, ar.hazards.length);

  w.set(base + AR_VISUAL_SEED, ar.visual?.seedSalt ?? 0);
  w.set(base + AR_VISUAL_LAYERS, ar.visual?.parallaxLayers ?? 0);
  w.set(base + AR_VISUAL_PALETTE, lookup(PALETTE_BY_NAME, ar.visual?.palette ?? 'null') ?? 0);
  visualWords.push(base + AR_VISUAL_SEED, base + AR_VISUAL_LAYERS, base + AR_VISUAL_PALETTE);

  if (ar.hazards.length > 0) {
    const off = w.reserve(HAZARD_RECORD_SIZE * ar.hazards.length);
    w.set(base + AR_HAZARD_OFF, off);
    ar.hazards.forEach((h, i) => {
      const at = off + i * HAZARD_RECORD_SIZE;
      w.set(at + HZ_KIND, lookup(HAZARD_BY_NAME, h.kind) ?? 0);
      w.set(at + HZ_X, toQ(h.x ?? 0));
      w.set(at + HZ_W, toQ(h.w ?? 0));
      w.set(at + HZ_PERIOD, h.period ?? 0);
      w.set(at + HZ_DAMAGE, h.damage ?? 0);
    });
  }

  return {
    id: ar.id,
    name: ar.name,
    planet: ar.planet,
    index,
    env: { ...ar.env },
    forceAdaptOne: ar.forceAdaptOne === true,
  };
}

/**
 * Pełna kompilacja z metadanymi. `validate()` idzie PRZED kompilacją i rzuca
 * twardym błędem — kompilator zakłada dane poprawne i nie duplikuje reguł.
 */
export function compileDetailed(src: ContentSource): Compiled {
  validate(src);

  const chars = [...src.characters].sort((a, b) => a.def.id - b.def.id).map((c) => c.def);
  const arenas = [...src.arenas].sort((a, b) => a.def.id - b.def.id).map((a) => a.def);

  const w = new WordWriter();
  w.reserve(CONTENT_HEADER_SIZE);
  const charTable = w.reserve(chars.length);
  const arenaTable = w.reserve(arenas.length);

  const visualWords: number[] = [];
  const charMeta: CharacterMeta[] = [];
  chars.forEach((ch, i) => {
    const at = w.length;
    w.set(charTable + i, at);
    charMeta.push(writeCharacter(w, ch, i, visualWords));
  });

  const arenaMeta: ArenaMeta[] = [];
  arenas.forEach((ar, i) => {
    const at = w.length;
    w.set(arenaTable + i, at);
    arenaMeta.push(writeArena(w, ar, i, visualWords));
  });

  w.set(C_MAGIC, CONTENT_MAGIC);
  w.set(C_VERSION, CONTENT_VERSION);
  w.set(C_CHAR_COUNT, chars.length);
  w.set(C_ARENA_COUNT, arenas.length);
  w.set(C_CHAR_TABLE, charTable);
  w.set(C_ARENA_TABLE, arenaTable);

  const words = w.toInt32Array();

  // Hash sim: bez pól czytanych wyłącznie przez render i bez samych pól hashy.
  const skipSim = new Set<number>([C_HASH_SIM, C_HASH_ALL, ...visualWords]);
  const skipAll = new Set<number>([C_HASH_SIM, C_HASH_ALL]);
  const hashSim = hashWords(words, skipSim);
  const hashAll = foldPoses(hashWords(words, skipAll), charMeta);

  words[C_HASH_SIM] = hashSim | 0;
  words[C_HASH_ALL] = hashAll | 0;

  return {
    buffer: words.buffer as ArrayBuffer,
    words,
    hashSim,
    hashAll,
    characters: charMeta,
    arenas: arenaMeta,
  };
}

/** JSON → bufor. To jest wejście dla `sim.init()`. */
export function compile(src: ContentSource): ArrayBuffer {
  return compileDetailed(src).buffer;
}

/** Hash z gotowego bufora (bez rekompilacji) — do handshake'u meczu. */
export function readHashes(buffer: ArrayBuffer): { sim: number; all: number } {
  const c = new Int32Array(buffer);
  return { sim: (c[C_HASH_SIM] ?? 0) >>> 0, all: (c[C_HASH_ALL] ?? 0) >>> 0 };
}
