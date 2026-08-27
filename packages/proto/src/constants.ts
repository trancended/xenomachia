// KONTRAKT — nie edytuj bez uzgodnienia z wątkiem nadrzędnym.
// Zmiana którejkolwiek wersji poniżej unieważnia zapisane replaye albo mecze
// między klientami. Patrz docs/02-DETERMINIZM.md §7.

/** Układ bufora stanu. Zmiana = stare replaye nieodtwarzalne. */
export const LAYOUT_VERSION = 1;

/** Logika symulacji. Zmiana = replay się odtworzy, ale wynik może się różnić. */
export const SIM_VERSION = 1;

/** Wersja ramek sieciowych. Rozjazd = odmowa połączenia. */
export const WIRE_VERSION = 1;

/** Wersja formatu pliku replaya. */
export const REPLAY_VERSION = 1;

// ---------------------------------------------------------------------------
// Czas
// ---------------------------------------------------------------------------

/** Krok symulacji. Stały, nigdy nie zależny od czasu ramki renderowania. */
export const TICK_HZ = 60;

/** Maksymalna głębokość cofnięcia rollbacku (klatki). GDD §11.3. */
export const ROLLBACK_FRAMES = 8;

/** Ile snapshotów trzyma ring buffer. ROLLBACK_FRAMES + zapas na predykcję. */
export const SNAPSHOT_RING = 12;

/** Bazowe opóźnienie wejścia w klatkach; adaptacyjne do INPUT_DELAY_MAX. */
export const INPUT_DELAY_BASE = 2;
export const INPUT_DELAY_MAX = 4;

/** Co ile klatek liczymy i wymieniamy checksum. docs/02-DETERMINIZM.md §4. */
export const CHECKSUM_INTERVAL = 30;

/** Ile ostatnich klatek wejścia wysyłamy redundantnie w jednej ramce INPUT. */
export const INPUT_REDUNDANCY = 8;

// ---------------------------------------------------------------------------
// Arytmetyka stałoprzecinkowa Q16.16
// ---------------------------------------------------------------------------

export const Q_SHIFT = 16;
/** 1.0 w Q16.16 */
export const Q_ONE = 1 << Q_SHIFT;

/** Pełny obrót w jednostkach kątowych (Q12). docs/04-CONTENT.md §4. */
export const ANGLE_FULL = 4096;
export const ANGLE_MASK = ANGLE_FULL - 1;

/** Rozmiar tablicy lookupowej sinusa. Musi dzielić ANGLE_FULL. */
export const SIN_TABLE_SIZE = 1024;

// ---------------------------------------------------------------------------
// Wymiary świata
// ---------------------------------------------------------------------------

/**
 * Jednostka świata (u). Arena ma szerokość zadaną w u; render przelicza je na
 * piksele. W symulacji nie ma pojęcia piksela — rozdzielczość renderowania nie
 * ma prawa dotknąć mechaniki.
 */
export const WORLD_UNIT = Q_ONE;

/** Maksymalna liczba graczy w meczu. */
export const MAX_PLAYERS = 2;

/** Sloty pocisków (wspólna pula dla obu graczy). */
export const MAX_PROJECTILES = 16;

/** Sloty osobników roju (NNIX) — pozycje są w symulacji, bo tworzą hurtboxy. */
export const MAX_SWARM = 48;

/** Sloty segmentów morfologii na postać. GDD §4.2 mówi 4–6. */
export const MAX_SEGMENTS = 6;

/** Ile klatek historii kierunku trzymamy do rozpoznawania motion inputów. */
export const DIR_HISTORY = 16;

// ---------------------------------------------------------------------------
// Reguły rundy (GDD §3)
// ---------------------------------------------------------------------------

export const ROUNDS_TO_WIN = 2;
export const ROUND_TIME_SECONDS = 99;
export const ROUND_TIME_FRAMES = ROUND_TIME_SECONDS * TICK_HZ;

/** Zasoby (GDD §4). */
export const SURGE_MAX = 300;
export const SURGE_PER_BAR = 100;
export const ADAPT_MAX = 100;
