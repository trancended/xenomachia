// Odczyt skompilowanego bufora contentu. docs/04-CONTENT.md.
//
// `sim` NIE importuje `packages/content` — dostaje bajty i czyta je przez
// helpery z `proto/content-buffer.ts`. Wszystko, czego w tamtym pliku nie ma
// (tablica aren, chodzenie po grupach hurtboxów), jest tutaj i jest zgłoszone
// w raporcie wątku jako brak kontraktu.
//
// Bufor contentu jest niezmienny przez cały mecz i identyczny na obu klientach
// (pilnuje tego CONTENT_HASH w handshake'u), więc trzymanie go w module NIE
// łamie zasady „zero stanu poza buforem stanu" — to jest dana wejściowa,
// nie stan.

import {
  CONTENT_MAGIC,
  C_MAGIC,
  C_VERSION,
  C_HASH_SIM,
  C_CHAR_COUNT,
  C_ARENA_COUNT,
  C_ARENA_TABLE,
  CHAR_RECORD_SIZE,
  CH_MOVE_COUNT,
  CH_SEG_COUNT,
  CH_MOVE_TABLE_OFF,
  MV_HURT_OFF,
  MV_HURT_GROUP_COUNT,
  HG_COUNT,
  HURT_GROUP_HEADER,
  HURTBOX_RECORD_SIZE,
  ARENA_RECORD_SIZE,
  AR_ID,
  charOffset,
  findCharIndex,
  segmentOffset,
  moveOffset,
  hitboxOffset,
  TICK_HZ,
  Q_ONE,
} from '@xeno/proto';

import { divQ, fromInt } from './fixed.ts';

/** Bufor contentu. Ustawiany raz przez `sim.init()`, potem tylko czytany. */
let content: Int32Array = new Int32Array(0);

/** 1 sekunda w klatkach, w Q16.16 — stała konwersji „na sekundę" → „na klatkę". */
const HZ_Q = fromInt(TICK_HZ);

export function setContent(buf: ArrayBuffer): void {
  const w = new Int32Array(buf);
  if (w.length < 8) throw new Error('content: bufor za krótki');
  if (w[C_MAGIC] !== CONTENT_MAGIC) {
    throw new Error(`content: zły magic (${w[C_MAGIC]}), oczekiwano XNC1`);
  }
  if ((w[C_VERSION] as number) < 1) throw new Error('content: zła wersja');
  content = w;
}

export function contentLoaded(): boolean {
  return content.length > 0;
}

export function contentWords(): Int32Array {
  return content;
}

/** Hash części wpływającej na symulację — jedzie w handshake'u meczu. */
export function contentHashSim(): number {
  return (content[C_HASH_SIM] ?? 0) >>> 0;
}

// ---------------------------------------------------------------------------
// Postacie
// ---------------------------------------------------------------------------

export function charCount(): number {
  return content[C_CHAR_COUNT] ?? 0;
}

/**
 * Indeks postaci po `charId`. Gdy postaci nie ma w buforze, zwraca 0 —
 * symulacja nie ma prawa rzucić wyjątku ani wybrać „czegokolwiek". Cichy,
 * ale DETERMINISTYCZNY fallback jest jedynym bezpiecznym zachowaniem:
 * headless (`tools/headless`) domyślnie woła `--char0 0`.
 */
export function charIndexOf(charId: number): number {
  const i = findCharIndex(content, charId);
  return i < 0 ? 0 : i;
}

export function charRecord(index: number): number {
  return charOffset(content, index);
}

export function charField(charOff: number, field: number): number {
  return content[charOff + field] ?? 0;
}

/** Statystyka „na sekundę" z contentu → wartość na klatkę w Q16.16. */
export function perFrame(valuePerSecond: number): number {
  return divQ(valuePerSecond, HZ_Q);
}

// ---------------------------------------------------------------------------
// Segmenty morfologii
// ---------------------------------------------------------------------------

export function segCount(charOff: number): number {
  const n = content[charOff + CH_SEG_COUNT] ?? 0;
  return n < 0 ? 0 : n;
}

export function segRecord(charOff: number, seg: number): number {
  return segmentOffset(content, charOff, seg);
}

export function segField(charOff: number, seg: number, field: number): number {
  return content[segmentOffset(content, charOff, seg) + field] ?? 0;
}

// ---------------------------------------------------------------------------
// Ruchy
// ---------------------------------------------------------------------------

export function moveCount(charOff: number): number {
  const n = content[charOff + CH_MOVE_COUNT] ?? 0;
  return n < 0 ? 0 : n;
}

export function moveRecord(charOff: number, move: number): number {
  return moveOffset(content, charOff, move);
}

export function moveField(moveOff: number, field: number): number {
  return content[moveOff + field] ?? 0;
}

export function hitboxRecord(moveOff: number, hb: number): number {
  return hitboxOffset(content, moveOff, hb);
}

export function hitboxField(hbOff: number, field: number): number {
  return content[hbOff + field] ?? 0;
}

/**
 * Offset grupy nadpisań hurtboxa o indeksie `g`.
 *
 * Grupy mają zmienną długość (nagłówek + count × rekord), więc trzeba przez nie
 * przejść. Liczby są małe (0–3 grupy na ruch), a pętla jest po indeksach, więc
 * jest to bezpieczne w gorącej ścieżce. Zwraca −1, gdy grupy nie ma.
 */
export function hurtGroupRecord(moveOff: number, g: number): number {
  const count = content[moveOff + MV_HURT_GROUP_COUNT] ?? 0;
  if (g < 0 || g >= count) return -1;
  let off = content[moveOff + MV_HURT_OFF] ?? 0;
  for (let i = 0; i < g; i++) {
    const n = content[off + HG_COUNT] ?? 0;
    off += HURT_GROUP_HEADER + n * HURTBOX_RECORD_SIZE;
  }
  return off;
}

export function hurtGroupCount(moveOff: number): number {
  const n = content[moveOff + MV_HURT_GROUP_COUNT] ?? 0;
  return n < 0 ? 0 : n;
}

export function hurtGroupField(groupOff: number, field: number): number {
  return content[groupOff + field] ?? 0;
}

export function hurtBoxRecord(groupOff: number, i: number): number {
  return groupOff + HURT_GROUP_HEADER + i * HURTBOX_RECORD_SIZE;
}

// ---------------------------------------------------------------------------
// Areny
//
// `proto/content-buffer.ts` ma helpery tylko dla postaci; tablica aren jest
// zbudowana identycznie (offsety bezwzględne w słowach), więc czytamy ją tym
// samym wzorem. Zgłoszone w raporcie jako brak w kontrakcie.
// ---------------------------------------------------------------------------

export function arenaCount(): number {
  return content[C_ARENA_COUNT] ?? 0;
}

export function arenaRecord(index: number): number {
  const table = content[C_ARENA_TABLE] ?? 0;
  return content[table + index] ?? 0;
}

/** Indeks areny po `arenaId`; brak → 0 (patrz komentarz przy `charIndexOf`). */
export function arenaIndexOf(arenaId: number): number {
  const count = arenaCount();
  for (let i = 0; i < count; i++) {
    if (content[arenaRecord(i) + AR_ID] === arenaId) return i;
  }
  return 0;
}

export function arenaField(arenaOff: number, field: number): number {
  return content[arenaOff + field] ?? 0;
}

// ---------------------------------------------------------------------------
// Wartości awaryjne — używane, gdy content jest pusty (nie powinno się zdarzyć
// poza testami jednostkowymi, ale symulacja musi wtedy działać, nie wybuchać).
// ---------------------------------------------------------------------------

export const FALLBACK_VIT = 1000;
export const FALLBACK_WALK = fromInt(3); // u/s
export const FALLBACK_DASH = fromInt(6);
export const FALLBACK_JUMP = fromInt(14);
export const FALLBACK_PUSH_W = (3 * Q_ONE) >> 1; // 1.5 u
export const FALLBACK_PUSH_H = 4 * Q_ONE;
export const FALLBACK_ARENA_W = fromInt(64);
export const FALLBACK_CEILING = fromInt(40);

/** Rozmiary rekordów potrzebne walidatorowi bufora w testach. */
export const RECORD_SIZES = {
  char: CHAR_RECORD_SIZE,
  arena: ARENA_RECORD_SIZE,
} as const;

export { CH_MOVE_TABLE_OFF };
