// Config klienta do ZRZUTÓW i testów headless. Port 5178.
//
// Jedyna różnica wobec `vite.config.ts` to `hmr: false`, ale to jest różnica
// między działającym a wiszącym zrzutem — i kosztowała już dwa wątki:
//
//   1. Chrome headless z `--screenshot` czeka na „stronę załadowaną". Otwarty
//      websocket HMR sprawia, że ten moment nigdy nie nadchodzi (wątek T2,
//      `docs/status/T2-render.md`).
//   2. Przy pierwszym wejściu Vite doptymalizowuje zależności i wysyła kanałem
//      HMR `full-reload`. W teście E2E wygląda to jak restart meczu w losowym
//      momencie: licznik rund wraca do zera, a wina wygląda na wine symulacji.
//      Zmierzone: mecz resetował się po ~14 s i ~35 s.
//
// Sterowanie klientem przez CDP (prawdziwe `Input.dispatchKeyEvent`) działa na
// tym configu bez żadnych dodatków — patrz docs/status/T5-content-ui.md.

import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  root: here('.'),
  base: './',

  resolve: {
    // Ta lista MUSI być identyczna z `vite.config.ts`. Config zrzutowy, który
    // rozwiązuje inny zestaw pakietów niż config deweloperski, testuje inną
    // aplikację niż ta, którą się gra — a różnica wyjdzie dopiero w E2E i będzie
    // wyglądać na błąd gry.
    alias: {
      '@xeno/proto': here('../../packages/proto/src/index.ts'),
      '@xeno/sim': here('../../packages/sim/src/index.ts'),
      '@xeno/render': here('../../packages/render/src/index.ts'),
      '@xeno/netcode': here('../../packages/netcode/src/index.ts'),
      '@xeno/content': here('../../packages/content/src/index.ts'),
      '@xeno/ui': here('../../packages/ui/src/index.ts'),
    },
  },

  // `pixi.js` jest doptymalizowany PRZY STARCIE SERWERA, a nie w chwili, w której
  // ktoś pierwszy raz wejdzie z `?render=pixi`. Powód jest ten sam co przy
  // `hmr: false` w nagłówku: odkrycie nowej zależności w trakcie ładowania strony
  // kończy się przeładowaniem, a w teście E2E przeładowanie wygląda jak restart
  // meczu w losowym momencie — licznik rund wraca do zera i wina wygląda na winę
  // symulacji. Z wyłączonym HMR to przeładowanie nie ma nawet jak dojść.
  optimizeDeps: { include: ['pixi.js'] },

  server: {
    port: 5178,
    strictPort: true,
    hmr: false,
    fs: { allow: [here('../..')] },
  },

  plugins: [svelte()],
});
