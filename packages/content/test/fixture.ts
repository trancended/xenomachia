// Minimalny, POPRAWNY content do testów walidatora.
//
// Zasada: fixture przechodzi walidację bez jednej usterki, a każdy test psuje
// w nim DOKŁADNIE JEDNĄ rzecz i sprawdza, że wypadł dokładnie ten kod reguły.
// Inaczej test „walidator coś zgłosił" przechodzi też wtedy, gdy zgłosił coś
// zupełnie innego niż reguła, o którą chodzi.
//
// Ten plik nie kończy się na `.test.ts`, więc `node --test` go nie uruchamia.

import type { ContentSource, SourceArena, SourceCharacter } from '../src/index.ts';

/** Głęboka kopia — testy mutują fixture i nie mogą sobie nawzajem psuć danych. */
export function clone<T>(v: T): T {
  return structuredClone(v);
}

export function minimalCharacter(): SourceCharacter {
  return {
    id: 1,
    name: 'TEST-ONE',
    planet: 'Testis',
    material: 'chitin',
    native: { G: 1.0, rho: 1.0, lambda: 1.0, T: 1.0 },
    tolerance: { G: 1.0, rho: 1.0, lambda: 1.0, T: 1.0 },
    stats: { vit: 1000, walk: 3.0, dash: 5.5, defense: 1.0, jumpVel: 13.0, airOptions: ['doubleJump'] },
    segments: [
      { id: 'arm', integrity: 100, onFracture: ['loseArmor'] },
      { id: 'body', integrity: 100, onFracture: [] },
      { id: 'legs', integrity: 100, onFracture: ['walkSpeed-20', 'backdashNoInvuln'] },
      { id: 'head', integrity: 100, onFracture: ['loseBrace'] },
    ],
    // Maska per POSTAĆ to wyłącznie statystyki globalne. Czułość pojedynczego
    // ruchu ("range" 6H) siedzi w `envSensitive` tego ruchu (MV_ENV_SENSITIVE).
    envSensitive: ['dashSpeed'],
    bones: [
      { id: 'root', parent: null, len: 0, w0: 0, w1: 0, segment: null },
      { id: 'torso', parent: 'root', len: 40, w0: 30, w1: 24, segment: 'body' },
      { id: 'arm_a', parent: 'torso', len: 36, w0: 16, w1: 12, segment: 'arm' },
    ],
    // Domyślny zestaw hurtboxów (kontrakt CH_HURTBOX_OFF/COUNT). Pole jest
    // WYMAGANE — bez niego symulacja nie ma skąd wziąć segmentu trafienia
    // w postać, która nie wykonuje ruchu. `x`/`y` to środek, `w`/`h` pełne
    // wymiary, jednostki świata; kolejność rozstrzyga remisy (rdzeń przed
    // kończynami). Pushbox fixture'u jest domyślny: 1.1 × 2.4 u.
    hurtboxes: [
      { x: 0.0, y: -2.1, w: 0.36, h: 0.5, segment: 'head' },
      { x: 0.0, y: -1.5, w: 0.6, h: 0.7, segment: 'body' },
      { x: 0.0, y: -0.6, w: 0.55, h: 1.2, segment: 'legs' },
      { x: 0.35, y: -1.5, w: 0.5, h: 0.4, segment: 'arm' },
    ],
    moves: [
      {
        id: '5L',
        name: 'Poke',
        input: { motion: 'none', buttons: ['L'], stance: 'ground' },
        startup: 6,
        active: 2,
        recovery: 10,
        // onBlock = blockstun + active − recovery − 1 = 8 + 2 − 10 − 1
        onBlock: -1,
        onHit: 3,
        damage: 26,
        rend: 0,
        proration: 0.9,
        attribute: ['high'],
        cancels: { onHit: ['special'], onBlock: [] },
        properties: [],
        sourceSegment: 'arm',
        hitboxes: [
          {
            frames: [6, 7],
            x: 1.0,
            y: -1.5,
            w: 0.9,
            h: 0.5,
            hitstun: 12,
            blockstun: 8,
            knockback: { x: 1.25, y: 0.0 },
            hitstop: 5,
            rend: 0,
          },
        ],
        hurtboxOverrides: [{ frames: [4, 9], boxes: [{ x: 0.5, y: -1.4, w: 1.2, h: 0.6, segment: 'arm' }] }],
        poseTrack: 'poke',
      },
      {
        id: '6H',
        name: 'Command Heavy',
        // Kierunek OSOBNYM polem — to jest cała zmiana kontraktu z 2026-08-13.
        input: { motion: 'none', direction: '6', buttons: ['H'], stance: 'ground' },
        startup: 18,
        active: 3,
        recovery: 28,
        // onBlock = 17 + 3 − 28 − 1
        onBlock: -9,
        onHit: 2,
        damage: 90,
        rend: 24,
        proration: 0.75,
        attribute: ['high', 'pierceBrace'],
        cancels: { onHit: ['surge'], onBlock: [] },
        properties: ['wallsplatOnCounter', 'armor'],
        sourceSegment: 'arm',
        hitboxes: [
          {
            frames: [18, 20],
            x: 1.6,
            y: -1.7,
            w: 1.4,
            h: 0.75,
            hitstun: 26,
            blockstun: 17,
            knockback: { x: 3.5, y: -0.5 },
            hitstop: 10,
            rend: 24,
          },
        ],
        poseTrack: 'command_heavy',
        // Okno armoru: 1-indeksowane od startu ruchu (i4–18 = przez cały startup).
        armor: { hits: 1, frames: [4, 18] },
        // Czułość środowiskowa PER RUCH — dawne `move:6H.range` z maski postaci.
        envSensitive: ['range'],
      },
    ],
    poses: {
      poke: {
        keys: [
          { f: 0, angles: { torso: 30, arm_a: 3700 } },
          { f: 6, angles: { torso: 12, arm_a: 4000 }, ease: 'snap' },
          { f: 17, angles: { torso: 30, arm_a: 3700 } },
        ],
      },
      command_heavy: {
        keys: [
          { f: 0, angles: { torso: 30, arm_a: 3700 } },
          { f: 18, angles: { torso: 90, arm_a: 200 }, ease: 'snap' },
          { f: 48, angles: { torso: 30, arm_a: 3700 } },
        ],
      },
    },
  };
}

export function minimalArena(): SourceArena {
  return {
    id: 1,
    name: 'Test Chamber',
    planet: 'Testis',
    env: { G: 1.0, rho: 1.0, lambda: 1.0, T: 1.0 },
    forceAdaptOne: true,
    width: 64,
    ceiling: 40,
    walls: 'hard',
    hazards: [],
    visual: { seedSalt: 11, palette: 'null', parallaxLayers: 0 },
  };
}

export function minimalSource(): ContentSource {
  return {
    characters: [{ file: 'test/char.json', def: minimalCharacter() }],
    arenas: [{ file: 'test/arena.json', def: minimalArena() }],
  };
}
