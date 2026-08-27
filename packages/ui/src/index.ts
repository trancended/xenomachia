// packages/ui — wejście publiczne. Svelte 5 (runy w komponentach).
//
// UI nie importuje `@xeno/content` ani `@xeno/sim`: architektura dopuszcza
// wyłącznie `proto ← ui`. Nazwy postaci i aren przychodzą z zewnątrz jako
// zwykłe dane (`ContentInfo`), a stan meczu — jako słowa bufora przekazane
// do `ViewModel.read()`.

import { mount, unmount } from 'svelte';

import Shell from './Shell.svelte';
import { createStore, type Store } from './store.ts';
import type { UiEvents, UiState } from './types.ts';
import type { MatchView, MeterView } from './view-model.ts';

export * from './view-model.ts';
export * from './types.ts';
export { createStore, type Store, type ReadableStore } from './store.ts';

export type UiHandle = {
  /**
   * Punkt 5 pętli klatki (docs/01-ARCHITEKTURA.md §2). Dostaje GOTOWY model
   * widoku, nie bufor: HUD nie ma prawa wiedzieć, gdzie leży `P_VIT`.
   */
  sync(match: MatchView | null, meter: MeterView | null, fps: number): void;
  patch(part: Partial<UiState>): void;
  state(): UiState;
  destroy(): void;
};

export function mountUi(target: HTMLElement, initial: UiState, events: UiEvents): UiHandle {
  const store: Store<UiState> = createStore(initial);
  const app = mount(Shell, { target, props: { store, events } });

  return {
    sync(match: MatchView | null, meter: MeterView | null, fps: number): void {
      // Nowy obiekt zamiast mutacji: store rozsyła referencję, a komponent
      // porównuje ją tożsamościowo. Mutacja w miejscu nie odpaliłaby widoku.
      store.set({ ...store.get(), match, meter, fps });
    },
    patch(part: Partial<UiState>): void {
      store.patch(part);
    },
    state(): UiState {
      return store.get();
    },
    destroy(): void {
      void unmount(app);
    },
  };
}
