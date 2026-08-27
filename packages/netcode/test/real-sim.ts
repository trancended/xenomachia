// Wczytanie PRAWDZIWEJ symulacji dla testów netcode'u.
//
// ==========================================================================
// PO CO OSOBNY PLIK, SKORO JEST `src/dev/toy-sim.ts`
// ==========================================================================
// Poligon zostaje — jest szybszy, rozjeżdża się na pierwszym checksumie
// i nie wymaga contentu, więc do debugowania rollbacku dalej nadaje się
// najlepiej. Ale poligon nie jest grą: nie ma FSM, nie ma trafień z ramkami
// aktywności, nie ma adaptacji ani morfologii. Rollback, który jest
// przezroczysty na 25 słowach stanu, nie jest przez to udowodniony na 2624
// bajtach z hitstopem, kamerą i licznikiem rundy.
//
// Dlatego od sesji 5 KAŻDE kryterium kamienia milowego (M4, M5) jest mierzone
// na `createSim()` z `@xeno/content`, a poligon obsługuje wyłącznie testy
// samego mechanizmu.
//
// ==========================================================================
// IMPORT DYNAMICZNY, NIE STATYCZNY
// ==========================================================================
// `packages/netcode` NIE ZALEŻY od `@xeno/sim` — cały netcode jest napisany
// przeciw `SimApi` z `proto` i to jest wymóg architektury (nagłówek
// `rollback.ts`), a nie estetyka. Import statyczny w katalogu `test/` niczego
// by nie złamał w kodzie produkcyjnym, ale postawiłby krawędź `netcode → sim`
// w grafie pakietu. Import dynamiczny trzyma tę krawędź tam, gdzie jej miejsce:
// w teście, na czas jednego wywołania, z czytelnym komunikatem, gdy `sim`
// jeszcze nie działa (ta sama zasada, co `tools/headless/src/load-sim.ts`).

import type { MatchConfig, SimApi } from '@xeno/proto';

export type RealSim = {
  sim: SimApi;
  content: ArrayBuffer;
  /** Hash całego contentu — ten sam, którym peerowie porównują się w HELLO. */
  contentHash: number;
};

let cached: RealSim | null = null;

/**
 * Symulacja + skompilowany content, wczytane raz na proces.
 *
 * Cache jest tu ŚWIADOMY, mimo że `buildDefault()` celowo go nie ma: tam
 * chodzi o to, żeby sim i render nie dostały tego samego mutowalnego bufora.
 * Tutaj jest jeden konsument (`sim.init`), a kompilacja rostera przy każdym
 * teście z osobna to sekundy dodane do zestawu bez żadnego zysku.
 */
export async function loadRealSim(): Promise<RealSim> {
  if (cached !== null) return cached;

  const simMod = (await import('@xeno/sim')) as { createSim(): SimApi };
  const contentMod = (await import('@xeno/content')) as {
    buildDefault(): ArrayBuffer;
    readHashes(buf: ArrayBuffer): { sim: number; all: number };
  };

  const content = contentMod.buildDefault();
  const sim = simMod.createSim();
  sim.init(content);
  cached = { sim, content, contentHash: contentMod.readHashes(content).all >>> 0 };
  return cached;
}

/**
 * Konfiguracja meczu do testów. Dwie różne postacie, żeby oba drzewa FSM były
 * w ruchu, i BEZ `nullAdapt` — adaptacja jest stanem, który rollback musi
 * cofać tak samo jak pozycję. Wyłączenie jej zawęziłoby pokrycie dokładnie
 * o tę część stanu, która narasta powoli i przez to najłatwiej przeżywa
 * niepoprawne cofnięcie niezauważona.
 */
export function realMatchConfig(seed: number): MatchConfig {
  return { seed: seed >>> 0, arenaId: 0, chars: [0, 1] };
}
