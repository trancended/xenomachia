// Vite dla POLIGONU renderu. Port 5176.
//
// Osobny config od `apps/client/vite.config.ts` (5175) celowo: poligon ma
// wstawać bez klienta, bez Svelte i bez UI — kiedy obraz znika, chcemy wiedzieć,
// czy zepsuł go render, czy coś dookoła niego.
//
// Porty: 5173/5174 zajęte przez inne projekty w `aa/`, 5175 zarezerwowany dla
// klienta. `strictPort` jest OBOWIĄZKOWY — bez niego Vite po cichu wstaje na
// kolejnym wolnym porcie, czyli na cudzym.
//
//   npx vite --config packages/render/vite.config.ts
//   →  http://localhost:5176/src/dev/harness.html

import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  root: here('.'),
  base: './',

  resolve: {
    // Ten sam zapis co `paths` w tsconfig.json — aliasy zamiast `npm link`.
    alias: {
      '@xeno/proto': here('../proto/src/index.ts'),
      '@xeno/sim': here('../sim/src/index.ts'),
      '@xeno/content': here('../content/src/index.ts'),
      '@xeno/render': here('./src/index.ts'),
    },
  },

  server: {
    port: 5176,
    strictPort: true,
    fs: {
      // Content jest wczytywany jako ZASÓB spoza `root`
      // (packages/content/content/*.json przez `new URL(..., import.meta.url)`).
      allow: [here('../..')],
    },
  },
});
