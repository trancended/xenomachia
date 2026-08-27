// packages/content — wejście publiczne. docs/04-CONTENT.md.
//
// Ścieżka danych: pliki JSON → validate() → compile() → ArrayBuffer → sim.init().
// Symulacja nigdy nie widzi obiektów JS z tych plików (patrz nagłówek
// content-schema.ts w kontrakcie).
//
// WCZYTYWANIE W DWÓCH ŚRODOWISKACH
// Ten sam pakiet wczytuje `tools/headless` (Node, synchronicznie) i `apps/client`
// (przeglądarka, przez Vite). Dlatego:
//   * lista plików jest JAWNYM MANIFESTEM (`CONTENT_FILES`), a nie skanem katalogu
//     — kolejność wejścia jest wtedy częścią kodu, a nie kolejnością zwróconą
//     przez system plików; do bufora i tak wchodzą posortowane po `id`,
//     ale ma to znaczenie dla komunikatów błędów i dla przyszłego hot reloadu;
//   * ścieżki są zapisane jako `new URL('...', import.meta.url)` — Node umie
//     to podać `readFileSync`, a Vite przepisuje ten wzorzec na URL zasobu;
//   * dostęp do `fs` idzie przez `process.getBuiltinModule('node:fs')`
//     (Node ≥ 22.3), a NIE przez `import 'node:fs'`. Statyczny import wciągnąłby
//     `node:fs` do bundla przeglądarki i wysypał build klienta.

import { compile, compileDetailed, type Compiled } from './compile.ts';
import {
  collectIssues,
  validate,
  ContentError,
  type ContentSource,
  type SourceArena,
  type SourceCharacter,
} from './schema.ts';

export {
  compile,
  compileDetailed,
  readHashes,
  CONTENT_VERSION,
  type ArenaMeta,
  type CharacterMeta,
  type Compiled,
  type PoseTrackData,
} from './compile.ts';

export {
  collectIssues,
  formatIssue,
  validate,
  validateArena,
  validateCharacter,
  expectedOnBlock,
  moveDuration,
  normalizeDirection,
  ContentError,
  type ContentSource,
  type SourceArena,
  type SourceCharacter,
  type SourceMove,
  type ValidationIssue,
} from './schema.ts';

export { fromQ, toQ, boneToQ, Q_ONE, Q_SHIFT } from './fixed.ts';
export * from './tables.ts';

// ---------------------------------------------------------------------------
// Manifest plików
// ---------------------------------------------------------------------------

export type ContentFileRef = {
  /** Nazwa w komunikatach błędów — krótka, stabilna, niezależna od systemu. */
  readonly name: string;
  readonly url: URL;
};

export const CHARACTER_FILES: readonly ContentFileRef[] = [
  { name: 'characters/tzar-ekh.json', url: new URL('../content/characters/tzar-ekh.json', import.meta.url) },
  { name: 'characters/vor-kal.json', url: new URL('../content/characters/vor-kal.json', import.meta.url) },
];

export const ARENA_FILES: readonly ContentFileRef[] = [
  { name: 'arenas/null-chamber.json', url: new URL('../content/arenas/null-chamber.json', import.meta.url) },
  { name: 'arenas/slag-foundry.json', url: new URL('../content/arenas/slag-foundry.json', import.meta.url) },
  { name: 'arenas/canopy-spires.json', url: new URL('../content/arenas/canopy-spires.json', import.meta.url) },
];

// ---------------------------------------------------------------------------
// Odczyt plików
// ---------------------------------------------------------------------------

type NodeFsLike = {
  readFileSync(path: URL, options: { encoding: 'utf8' }): string;
};

type MaybeNodeProcess = {
  versions?: { node?: string };
  getBuiltinModule?: (id: string) => unknown;
};

/** `node:fs` bez statycznego importu — w przeglądarce zwraca `undefined`. */
function nodeFs(): NodeFsLike | undefined {
  const proc = (globalThis as { process?: MaybeNodeProcess }).process;
  if (proc?.versions?.node === undefined) return undefined;
  if (typeof proc.getBuiltinModule !== 'function') {
    throw new Error(
      'packages/content: ten Node nie ma process.getBuiltinModule() (wymagany ≥ 22.3). ' +
        'Podnieś Node albo użyj loadAllAsync().',
    );
  }
  return proc.getBuiltinModule('node:fs') as NodeFsLike;
}

function parseJson(name: string, text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    throw new ContentError([
      { code: 'content.parse', file: name, where: '', field: '(plik)', message: (err as Error).message },
    ]);
  }
}

function readTextSync(ref: ContentFileRef): string {
  const fs = nodeFs();
  if (fs === undefined) {
    throw new Error(
      `packages/content: loadAll() czyta z dysku i działa tylko w Node. ` +
        `W przeglądarce użyj loadAllAsync() / buildDefaultAsync() (plik: ${ref.name}).`,
    );
  }
  try {
    return fs.readFileSync(ref.url, { encoding: 'utf8' });
  } catch (err) {
    throw new Error(`packages/content: nie mogę wczytać ${ref.name} (${(err as Error).message})`);
  }
}

async function readTextAsync(ref: ContentFileRef): Promise<string> {
  const fs = nodeFs();
  if (fs !== undefined) return readTextSync(ref);
  const res = await fetch(ref.url.href);
  if (!res.ok) {
    throw new Error(`packages/content: nie mogę pobrać ${ref.name} (HTTP ${res.status})`);
  }
  return res.text();
}

// ---------------------------------------------------------------------------
// loadAll
// ---------------------------------------------------------------------------

function assemble(chars: readonly [string, unknown][], arenas: readonly [string, unknown][]): ContentSource {
  return {
    characters: chars.map(([file, def]) => ({ file, def: def as SourceCharacter })),
    arenas: arenas.map(([file, def]) => ({ file, def: def as SourceArena })),
  };
}

/**
 * Wczytuje cały content z dysku. SYNCHRONICZNIE i tylko w Node — tak wołają
 * `tools/headless/src/load-sim.ts` i testy.
 *
 * Nie waliduje: walidacja jest osobnym krokiem (`validate()`), bo narzędzia
 * chcą czasem zobaczyć wszystkie usterki naraz zamiast dostać wyjątek.
 */
export function loadAll(): ContentSource {
  return assemble(
    CHARACTER_FILES.map((r) => [r.name, parseJson(r.name, readTextSync(r))]),
    ARENA_FILES.map((r) => [r.name, parseJson(r.name, readTextSync(r))]),
  );
}

/** To samo, ale działa też w przeglądarce (fetch). */
export async function loadAllAsync(): Promise<ContentSource> {
  const chars = await Promise.all(
    CHARACTER_FILES.map(async (r): Promise<[string, unknown]> => [r.name, parseJson(r.name, await readTextAsync(r))]),
  );
  const arenas = await Promise.all(
    ARENA_FILES.map(async (r): Promise<[string, unknown]> => [r.name, parseJson(r.name, await readTextAsync(r))]),
  );
  return assemble(chars, arenas);
}

// ---------------------------------------------------------------------------
// buildDefault
// ---------------------------------------------------------------------------

/**
 * Domyślny bufor contentu — wszystko z manifestu, zwalidowane i skompilowane.
 * `sim.init(buildDefault())` to cała ścieżka startowa gry.
 *
 * Bez pamięci podręcznej: kompilacja całego rostera to ułamek milisekundy,
 * a cache dawałby wątkowi sim ten sam `ArrayBuffer` co renderowi — czyli
 * współdzieloną, mutowalną pamięć między dwoma właścicielami.
 */
export function buildDefault(): ArrayBuffer {
  return compile(loadAll());
}

/** Bufor + metadane (nazwy postaci, aren, ścieżki poz) dla UI i renderu. */
export function buildDefaultDetailed(): Compiled {
  return compileDetailed(loadAll());
}

export async function buildDefaultAsync(): Promise<ArrayBuffer> {
  return compile(await loadAllAsync());
}

export async function buildDefaultDetailedAsync(): Promise<Compiled> {
  return compileDetailed(await loadAllAsync());
}

/**
 * Wczytuje i sprawdza, nie kompilując. Zwraca listę usterek — pusta znaczy
 * „dane są poprawne". Do narzędzi i do CI.
 */
export function checkAll(): ReturnType<typeof collectIssues> {
  return collectIssues(loadAll());
}

/** Twardy stop na starcie gry: rzuca `ContentError` z pełną listą usterek. */
export function validateAll(): void {
  validate(loadAll());
}
