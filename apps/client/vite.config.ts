// Vite dla klienta XENOMACHII. Port 5175 (docs/06-KONWENCJE.md §1 — porty
// 4003 i 5175 są sprawdzone jako wolne; nie zmieniaj bez `lsof`).
//
// Konfiguracja jest wołana z KATALOGU GŁÓWNEGO repo (`npm run dev` →
// `vite --config apps/client/vite.config.ts`), więc wszystkie ścieżki liczymy
// od `import.meta.url` tego pliku, nie od `process.cwd()`.

import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  root: here('.'),
  // Repo nie jest publikowane pod ścieżką — bazowy URL zostaje względny,
  // żeby build dało się otworzyć również z pliku.
  base: './',

  resolve: {
    // Aliasy zamiast `npm link`: ten sam zapis co `paths` w tsconfig.json.
    //
    // `@xeno/render` JEST tu od 2026-08-25 i to nie znaczy, że potok jest
    // podłączony. Znaczy, że przełącznik `?render=pixi` ma dokąd sięgnąć.
    // Import w `src/view.ts` jest DYNAMICZNY, więc przy domyślnym grey-boksie
    // `pixi.js` nie wchodzi do wykonania w ogóle — kosztuje wyłącznie
    // prebundling przy starcie serwera.
    //
    // Warunek, który musiał wejść PIERWSZY i już wszedł: `tools/e2e` uruchamia
    // Chrome z `--enable-unsafe-swiftshader`. Bez tej flagi `--headless=new
    // --disable-gpu` nie daje kontekstu WebGL WCALE (ani WebGL2, ani WebGL1),
    // więc `Pipeline.create()` rzuciłoby przy starcie i jedyny test
    // przechodzący cały mecz przestałby przechodzić.
    alias: {
      '@xeno/proto': here('../../packages/proto/src/index.ts'),
      '@xeno/sim': here('../../packages/sim/src/index.ts'),
      '@xeno/render': here('../../packages/render/src/index.ts'),
      '@xeno/netcode': here('../../packages/netcode/src/index.ts'),
      '@xeno/content': here('../../packages/content/src/index.ts'),
      '@xeno/ui': here('../../packages/ui/src/index.ts'),
    },
  },

  server: {
    port: 5175,
    // Bez `strictPort` Vite po cichu wstałby na 5176, a inne projekty w `aa/`
    // trzymają swoje porty — cichy fallback to zajęty cudzy port.
    strictPort: true,
    fs: {
      // Content jest wczytywany jako ZASÓB spoza `root` (packages/content/content/*.json).
      allow: [here('../..')],
    },
  },

  plugins: [svelte()],
});
