// Typy warstwy UI. Osobny plik, żeby komponenty `.svelte` mogły je zaimportować
// bez cyklu przez `index.ts` (który je re-eksportuje).

import type { ArenaInfo, CharacterInfo, MatchView, MeterView } from './view-model.ts';

export type UiScreen = 'menu' | 'select' | 'match';

export type Selection = {
  chars: [number, number];
  arenaId: number;
};

/** Wiersz tabeli przypisań klawiszy: jedna akcja, obaj gracze. */
export type KeymapRow = {
  action: string;
  label: string;
  p0: string;
  p1: string;
};

export type UiState = {
  screen: UiScreen;
  /** Komunikat techniczny (ładowanie contentu, błąd) — nie mylić z `MatchView.message`. */
  status: string;
  /**
   * Nazwa warstwy obrazu, która narysowała to, co widać („greybox", „pixi").
   *
   * UI jej nie wybiera i nie zmienia — pokazuje ją, bo dwie warstwy rysujące tę
   * samą symulację wyglądają podobnie na tyle, żeby dało się pół godziny
   * poprawiać potok, patrząc na grey-box.
   */
  layer: string;
  fps: number;
  training: boolean;
  match: MatchView | null;
  meter: MeterView | null;
  characters: readonly CharacterInfo[];
  arenas: readonly ArenaInfo[];
  selection: Selection;
  keymap: readonly KeymapRow[];
  /** Trwa przechwytywanie klawisza dla tej akcji (ekran przypisań). */
  awaitingBind: { player: number; action: string } | null;
  padCount: number;
};

export type UiEvents = {
  onScreen(screen: UiScreen): void;
  onSelection(sel: Selection): void;
  onStart(): void;
  onToggleTraining(): void;
  onBind(player: number, action: string): void;
  onResetBindings(): void;
};
