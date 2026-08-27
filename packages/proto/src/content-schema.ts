// KONTRAKT — typy źródłowe frame data. docs/04-CONTENT.md.
//
// To są typy PLIKU JSON, nie skompilowanego bufora. Symulacja nigdy nie widzi
// tych obiektów — dostaje ArrayBuffer z content.compile(). Powód: iteracja po
// Object.keys() ma kolejność zależną od historii obiektu, a to jest dokładnie
// ta klasa błędu, która w EVOLUTIONS zmieniła wynik symulacji przez dopisanie
// martwej gałęzi `cond` (aa/docs/01-DETERMINIZM-BEAM.md §1).

export type EnvVector = {
  /** grawitacja 0.3–2.6 */ G: number;
  /** gęstość atmosfery 0.2–3.2 */ rho: number;
  /** energia otoczenia 0.4–1.6 */ lambda: number;
  /** temperatura 0.0–2.0 */ T: number;
};

/** Wagi osi we wzorze adaptacji (GDD §5.2): sqrt(Σ w_i · z_i²). */
export const ADAPT_WEIGHTS: EnvVector = { G: 0.35, rho: 0.25, lambda: 0.15, T: 0.25 };
export const ADAPT_A_MIN = 0.8;
export const ADAPT_A_MAX = 1.15;

export type AirOption = 'doubleJump' | 'airDash' | 'glide' | 'hover' | 'none';

export type FractureEffect =
  | 'loseArmor'
  | 'loseBrace'
  | 'loseLauncher'
  | 'loseWallsplat'
  | 'backdashNoInvuln'
  | `walkSpeed${number}`;

export type SegmentDef = {
  id: string;
  integrity: number;
  onFracture: FractureEffect[];
  /** KHRYSOL: kryształ się nie leczy (GDD §8.1). */
  noRegen?: boolean;
};

export type BoneDef = {
  id: string;
  parent: string | null;
  /** długość w jednostkach świata ×100 (int) */
  len: number;
  /** grubość u nasady / u końca */
  w0: number;
  w1: number;
  /** do którego segmentu morfologii należy — fraktura zmienia wygląd tej kości */
  segment: string | null;
};

export type MoveAttribute =
  | 'high'
  | 'low'
  | 'overhead'
  | 'unblockable'
  | 'pierceBrace'
  | 'projectile'
  | 'command_grab';

export type HitboxDef = {
  /** [pierwsza, ostatnia] klatka aktywności, liczone od startu ruchu */
  frames: [number, number];
  x: number;
  y: number;
  w: number;
  h: number;
  hitstun: number;
  blockstun: number;
  knockback: { x: number; y: number };
  hitstop: number;
  /** Obrażenia Integrity (atrybut Rend). Skalują się osobno — GDD §6. */
  rend?: number;
};

export type HurtboxDef = {
  x: number;
  y: number;
  w: number;
  h: number;
  /** KAŻDY hurtbox ma segment — bez tego system Rend nie ma jak działać. */
  segment: string;
};

export type MoveDef = {
  id: string;
  name: string;
  input: { motion: string; buttons: string[]; stance: 'ground' | 'air' | 'crouch' | 'any' };
  startup: number;
  active: number;
  recovery: number;
  onBlock: number;
  onHit: number;
  damage: number;
  rend: number;
  proration: number;
  attribute: MoveAttribute[];
  cancels: { onHit?: string[]; onBlock?: string[]; whiff?: string[] };
  properties: string[];
  /** Fraktura tego segmentu psuje ten ruch: −25% dmg, +2f startup, −1 własność. */
  sourceSegment: string;
  hitboxes: HitboxDef[];
  hurtboxOverrides?: { frames: [number, number]; boxes: HurtboxDef[] }[];
  poseTrack: string;
  /** Koszt SURGE (0 dla normali). */
  surgeCost?: number;
  /** Wymaga ≥1 fraktury (Sever Art). */
  requiresFracture?: boolean;
};

export type PoseKey = {
  f: number;
  /** kąty w Q12: 0..4095 = pełny obrót (nie stopnie, nie radiany) */
  angles: Record<string, number>;
  ease?: 'linear' | 'ease' | 'snap';
};

export type CharacterDef = {
  id: number;
  name: string;
  planet: string;
  native: EnvVector;
  tolerance: EnvVector;
  stats: {
    vit: number;
    walk: number;
    dash: number;
    defense: number;
    jumpVel: number;
    airOptions: AirOption[];
  };
  segments: SegmentDef[];
  /** Które statystyki podlegają współczynnikowi A. Jawna lista — GDD §5.2. */
  envSensitive: string[];
  bones: BoneDef[];
  moves: MoveDef[];
  poses: Record<string, { keys: PoseKey[] }>;
  /** Shader gatunku — czyta wyłącznie render. */
  material?: 'chitin' | 'crystal' | 'gas' | 'swarm' | 'mycelium' | 'parasite';
};

export type HazardDef = {
  kind: string;
  x?: number;
  w?: number;
  period?: number;
  damage?: number;
};

export type ArenaDef = {
  id: number;
  name: string;
  planet: string;
  env: EnvVector;
  /** Null Chamber: twarde A = 1.00 dla wszystkich (GDD §5.3). */
  forceAdaptOne?: boolean;
  width: number;
  ceiling: number;
  walls: 'hard' | 'ringout' | 'mixed';
  hazards: HazardDef[];
  /** Sekcja czytana WYŁĄCZNIE przez render. Nie wchodzi do contentHashSim. */
  visual?: {
    seedSalt: number;
    palette: string;
    parallaxLayers: number;
  };
};

// ---------------------------------------------------------------------------
// Skompilowany bufor — nagłówek. Szczegóły sekcji definiuje packages/content,
// ale nagłówek jest kontraktem, bo czyta go sim.init().
// ---------------------------------------------------------------------------

export const CONTENT_MAGIC = 0x584e4331; // "XNC1"

export const C_MAGIC = 0;
export const C_VERSION = 1;
export const C_HASH_SIM = 2; // hash części wpływającej na symulację
export const C_HASH_ALL = 3; // hash całości (z sekcją visual)
export const C_CHAR_COUNT = 4;
export const C_ARENA_COUNT = 5;
export const C_CHAR_TABLE = 6; // offset tablicy offsetów postaci
export const C_ARENA_TABLE = 7;
export const CONTENT_HEADER_SIZE = 8;
